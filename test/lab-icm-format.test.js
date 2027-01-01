// What the large-field tab says of its two computations (lab-format.js, #472 PR-C), on the real modules' own outputs: an exact value is
// said to be exact and carries no sample notation; a sampled one carries its error and its sample count; what cannot be said is not
// a number; a guaranteed prize is split from the part above it and a total that cannot be given back exactly is not given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FGS_DEPTH0_NOTE_KO, FGS_NOTE_KO, computeError, fgsView, fieldIcmView, parseNumberList, readFgsForm, readFieldIcmForm } from '../server/drill-public/lab-format.js';
import { estimateFieldIcm, estimateFieldModels } from '../training/icm/field-icm.js';
import { fgs, fgsDecision } from '../training/icm/fgs.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';

const dir = new URL('../training/data/', import.meta.url);
const pairTable = openAllin2(fs.readFileSync(new URL('allin2-v1.bin', dir)), fs.readFileSync(new URL('allin2-v1.sha256', dir), 'utf8').split(/\s+/)[0]);
const FIELD = { players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] };
const FGS = { stacks: [1000, 1000, 1000], button: 0, depth: 1, prizes: [50, 30, 20], samples: 100, seed: 1, blinds: [{ sb: 50, bb: 100, ante: 0 }], pairTable };
const text = (view) => JSON.stringify(view);

test('an exact field answer says exact and shows no sample notation, a sampled one shows its error and its sample count', () => {
  const exact = fieldIcmView({ kind: 'field', ...estimateFieldIcm(FIELD) });
  const section = exact.sections[0];
  assert.equal(section.sampling, '정확');
  assert.ok(section.seats.every((row) => /\(정확\)$/.test(row.value) && !/±/.test(row.value) && !/±/.test(row.share)));
  assert.match(section.field, /\(정확\)/);
  assert.ok(section.bubble.every((row) => /정확/.test(row.lines.join('')) && !/±|95%/.test(row.lines.join(''))));
  const sampled = fieldIcmView({ kind: 'field', ...estimateFieldIcm({ ...FIELD, players: 200, totalChips: 20000, field: { model: 'spread', cv: 1 }, samples: 1000, seed: 1 }) });
  const one = sampled.sections[0];
  assert.match(one.sampling, /표본 1000개 · 시드 1/);
  assert.ok(one.seats.every((row) => /±/.test(row.value) && /±/.test(row.share)));
  assert.match(one.field, /표본 오차를 산출하지 않아 보이지 않습니다/);
  assert.doesNotMatch(one.field, /\d/, 'no number is made up for the field sum of a sample');
  assert.ok(one.seats.some((row) => row.notes.some((note) => /희귀 상금/.test(note))), 'a thin seat says so');
});

test('a ratio that cannot be told is words, not a number; an analytic bubble row of a sample is shown exact', () => {
  const sampled = estimateFieldIcm({ ...FIELD, players: 200, totalChips: 20000, field: { model: 'spread', cv: 1 }, samples: 1000, seed: 1 });
  const view = fieldIcmView({ kind: 'field', ...sampled });
  assert.ok(sampled.bubble.some((row) => row.status === 'noisy'));
  for (const [i, row] of sampled.bubble.entries()) if (row.status !== 'ok') assert.match(view.sections[0].bubble[i].lines.join(' '), /숫자 없음/);
  // an analytic row: the same ratio for every sample
  const analytic = { ...sampled, bubble: [{ villain: 1, status: 'ok', source: 'exact', bf: 1.5, se: 0, sampling95: [1.5, 1.5], riskPremium: 0.1, riskPremiumSe: 0 }] };
  const row = fieldIcmView({ kind: 'field', ...analytic }).sections[0].bubble[0].lines.join(' ');
  assert.match(row, /정확/);
  assert.doesNotMatch(row, /±|95%|표본/);
  const regular = { ...sampled, bubble: [{ villain: 1, status: 'ok', bf: 1.5, se: 0.1, sampling95: [1.3, 1.7], riskPremium: 0.1, riskPremiumSe: 0.01 }] };
  const shown = fieldIcmView({ kind: 'field', ...regular }).sections[0].bubble[0].lines.join(' ');
  assert.match(shown, /± 0\.1/);
  assert.match(shown, /95% 구간 \[1\.3, 1\.7\] \(표본 1000 가운데 뒤 절반 500개로 추정\)/);
  const odd = fieldIcmView({ kind: 'field', ...{ ...regular, sampling: { ...regular.sampling, samples: 1001 } } }).sections[0].bubble[0].lines.join(' ');
  assert.match(odd, /뒤 절반 501개/);
});

test('a sampled row is not called exact for having no observed variance: only what says it is exact is (#536)', () => {
  const sampled = estimateFieldIcm({ ...FIELD, players: 200, totalChips: 20000, field: { model: 'spread', cv: 1 }, samples: 1000, seed: 1 });
  const lines = (row, method = sampled.method) => fieldIcmView({ kind: 'field', ...sampled, method, bubble: [row] }).sections[0].bubble[0].lines.join(' ');
  const row = { villain: 1, status: 'ok', bf: 1, se: 0, sampling95: [1, 1], riskPremium: 0, riskPremiumSe: 0 };
  const same = lines({ ...row, source: 'sampled' });
  assert.equal(same, '버블 팩터 1 · 위험 프리미엄 0 관측된 분산 0(표본 1000 가운데 뒤 절반 500개): 값이 같을 뿐 정확하다는 뜻이 아닙니다');
  // a row of an older service has no source: nothing is guessed from its error of 0
  assert.equal(lines(row), same);
  assert.equal(lines({ ...row, source: 'exact' }), '버블 팩터 1 (정확) · 위험 프리미엄 0 (정확)');
  // (where the whole result is exact, an older service's rows are too)
  for (const method of ['exact', 'closed-form']) assert.equal(lines(row, method), '버블 팩터 1 (정확) · 위험 프리미엄 0 (정확)');
});

test('a guaranteed prize is split from the part above it; a total that cannot be given back exactly is not shown', () => {
  const prizes = [1000001, 1000000, 1000000, 1000000, 1000000, 1000000, 1000000, 1000000, 1000000, 1000000];
  const small = estimateFieldIcm({ players: 10, totalChips: 1000, table: { stacks: [300, 200], hero: 0 }, prizes });
  assert.ok(small.floor > 0);
  const view = fieldIcmView({ kind: 'field', ...small }).sections[0];
  assert.ok(view.seats.every((row) => /보장 1000000 \+ 초과분/.test(row.value)));
  // a floor so large that the sum erases the part above it: the part is shown, the total and the share are not
  const F = 2 ** 45;
  const big = estimateFieldIcm({ players: 10, totalChips: 1000, table: { stacks: [300, 200], hero: 0 }, prizes: [F + 12, F + 5, F + 3, F + 1, F, F, F, F, F, F] });
  const erased = big.seats.some((seat) => big.floor + seat.equity.excess - big.floor !== seat.equity.excess || seat.equity.value - big.floor !== seat.equity.excess);
  const bigView = fieldIcmView({ kind: 'field', ...big }).sections[0];
  bigView.seats.forEach((row, i) => {
    const seat = big.seats[i];
    const back = seat.equity.value - big.floor === seat.equity.excess;
    assert.equal(/합계/.test(row.value) && !/보이지 않습니다/.test(row.value), back, `seat ${i}`);
    assert.equal(row.share === '—', !back, `share ${i}`);
  });
  assert.equal(typeof erased, 'boolean');
  assert.ok(bigView.seats.every((row) => row.value.startsWith(`보장 ${F} + `)), 'the guaranteed prize is not rounded');
  assert.match(fieldIcmView({ kind: 'field', ...small }).sections[0].field, /합계 8000000\.5/, 'a total that can be given back is given in full');
  // the field sum of an exact answer keeps the same rule
  assert.match(bigView.field, /보장 \d+×/);
});

test('the range between models: the signed difference with its standard error, exact endpoints an exact difference, a thin spread seat no number', () => {
  const sampled = estimateFieldModels({ players: 10, totalChips: 100, table: { stacks: [10, 10], hero: 0 }, prizes: [1000000, 1], samples: 1000, seed: 1 });
  const view = fieldIcmView({ kind: 'models', ...sampled });
  assert.equal(view.kind, 'models');
  assert.equal(view.sections.length, 2);
  assert.match(view.rangeNote, /오차 한계가 아닙니다/);
  view.range.forEach((row, i) => {
    if (sampled.spread.seats[i].thin) { assert.match(row.note, /정할 수 없습니다/); assert.equal(row.diff, null); } else assert.match(row.diff, /차이\(퍼진−같은 폭\) [-\d.e]+ ± /);
  });
  // a spread seat whose rare prize may be unseen: the difference is not a number
  const rare = estimateFieldModels({ players: 1000, totalChips: 100000, table: { stacks: [100, 100], hero: 0 }, prizes: [1000000, 1], samples: 1000, seed: 1 });
  assert.ok(rare.spread.seats.every((seat) => seat.thin));
  const rareView = fieldIcmView({ kind: 'models', ...rare });
  assert.ok(rareView.range.every((row) => row.diff === null && /정할 수 없습니다/.test(row.note)));
  const exact = estimateFieldModels({ players: 10, totalChips: 100, table: { stacks: [5, 5], hero: 0 }, prizes: [100], samples: 1000, seed: 1 });
  const exactView = fieldIcmView({ kind: 'models', ...exact });
  assert.match(exactView.range[0].diff, /^정확한 차이 0$/);
  assert.doesNotMatch(text(exactView.range), /±|표본/);
});

test('the game simulation: depth 0 is exact, a sampled value has its error, no variance and below resolution are told apart, an unresolved gain has no magnitude', () => {
  const zero = fgsView({ kind: 'fgs', ...fgs({ ...FGS, depth: 0 }) });
  assert.equal(zero.exact, true);
  assert.match(zero.headline, /정확/);
  assert.ok(zero.values.every((row) => !/±/.test(row.cell.text)));
  const one = fgsView({ kind: 'fgs', ...fgs(FGS) });
  assert.ok(one.values.every((row) => /±/.test(row.cell.text)));
  assert.match(one.headline, /깊이 1 · 표본 100개 · 시드 1/);
  const flat = fgsView({ kind: 'fgs', depth: 1, samples: 50, seed: 1, values: [{ seat: 0, value: 12.5, se: 0, resolution: 1e-12 }, { seat: 1, value: 1e-14, se: 1e-13, resolution: 1e-12 }, { seat: 2, value: 7, se: 5e-13, resolution: 1e-12 }],
    solves: 1, unconverged: 0, truncated: { range: [0], policySet: [0] }, lowCoverage: false, outsideModel: 0, decisionVisits: 0, assumptions: [] });
  assert.match(flat.values[0].cell.note, /관측된 분산 0\(표본 50\)/);
  assert.equal(flat.values[1].cell.gray, true);
  assert.match(flat.values[1].cell.note, /해상도\(1e-12\) 아래/);
  assert.match(flat.values[2].cell.note, /double 해상도\(1e-12\) 아래/);
  // the edge of the resolution: a value or an error exactly as large as it is below it
  const edge = fgsView({ kind: 'fgs', depth: 1, samples: 50, seed: 1, values: [{ seat: 0, value: 1e-12, se: 0.5, resolution: 1e-12 }, { seat: 1, value: 3, se: 1e-12, resolution: 1e-12 }],
    solves: 1, unconverged: 0, truncated: { range: [0], policySet: [0] }, lowCoverage: true, outsideModel: 0, decisionVisits: 5, assumptions: [] });
  assert.equal(edge.values[0].cell.gray, true);
  assert.match(edge.values[1].cell.note, /double 해상도\(1e-12\) 아래/);
  assert.ok(edge.diagnostics.some((line) => /정책 집합이 이 계산을 충분히 덮지 못합니다/.test(line)));
  assert.ok(flat.diagnostics.every((line) => !/덮지 못합니다/.test(line)), 'only when the answer says so');
  assert.ok(flat.diagnostics.some((line) => /결정이 한 번도 일어나지 않았습니다/.test(line)));
  assert.ok(flat.diagnostics.every((line) => !/0%/.test(line)));
  const decision = fgsDecision({ ...FGS, hero: 0, hand: 'AKs', history: '' });
  const view = fgsView({ kind: 'fgsDecision', ...decision });
  assert.match(view.headline, /AKs · 깊이 1 · 채택 100\/100/);
  assert.equal(view.horizons.length, 2);
  const hidden = fgsView({ kind: 'fgsDecision', ...decision, afterOneHand: { ...decision.afterOneHand, gain: { ...decision.afterOneHand.gain, resolved: false } } });
  assert.equal(hidden.horizons[0].gain.unresolved, true);
  assert.doesNotMatch(hidden.horizons[0].gain.text, /\d/);
  assert.match(hidden.horizons[0].gain.text, /정할 수 없습니다/);
});

test('the diagnostics keep their own denominators, and the hero warning is only for a hero whose first choice the pot cap took away', () => {
  const forced = fgsDecision({ ...FGS, stacks: [2, 1, 2], blinds: [{ sb: 1, bb: 2, ante: 0 }], hero: 0, hand: '72o', history: '' });
  const view = fgsView({ kind: 'fgsDecision', ...forced });
  assert.ok(view.diagnostics.some((line) => /강제된 푸시와 폴드의 비교\(off-policy\)/.test(line)));
  assert.ok(view.diagnostics.some((line) => new RegExp(`결정 방문 ${forced.decisionVisits}번 가운데`).test(line)));
  assert.ok(view.diagnostics.some((line) => new RegExp(`/${2 * forced.accepted}`).test(line)), 'the rollouts of both evaluations');
  const inside = fgsDecision({ ...FGS, stacks: [600, 600, 600, 600], blinds: [{ sb: 50, bb: 100, ante: 0 }], hero: 1, hand: 'AKs', history: '1', button: 1 });
  assert.equal(inside.heroOutside, false);
  assert.ok(inside.outsideModel > 0);
  assert.ok(fgsView({ kind: 'fgsDecision', ...inside }).diagnostics.every((line) => !/off-policy/.test(line)));
  const sampled = fgsView({ kind: 'fgs', ...fgs({ ...FGS, stacks: [2, 1, 2], blinds: [{ sb: 1, bb: 2, ante: 0 }] }) });
  assert.ok(sampled.diagnostics.some((line) => /수렴하지 못한 풀이: \d+\/\d+/.test(line)));
  assert.ok(sampled.diagnostics.some((line) => /\/100/.test(line)), 'the request\'s samples for a plain run');
});

test('the sentences of the refusals say what to do, and carry the module\'s own sentence and the counts only where they belong', () => {
  assert.match(computeError('LAB_FGS_UNREACHED', { accepted: 28, attempts: 20000 }), /시도 20000회 가운데 이력과 맞은 것 28회/);
  assert.doesNotMatch(computeError('LAB_FGS_UNREACHED', { accepted: 'x', attempts: 5 }), /\(시도/);
  assert.match(computeError('LAB_ICM_INVALID', 'players must be at least 4'), /players must be at least 4/);
  assert.doesNotMatch(computeError('LAB_ICM_INVALID', 'not\nprintable\u0000'), /printable/);
  assert.doesNotMatch(computeError('LAB_TIMEOUT', 'stack trace here'), /stack/);
  for (const code of ['LAB_ICM_LIMIT', 'LAB_FGS_OUT_OF_RANGE', 'LAB_TIMEOUT', 'LAB_TOO_LARGE', 'LAB_FAILED', 'LAB_BUSY', 'LAB_STUCK', 'GRID_LOCKED', 'PAYLOAD_TOO_LARGE']) {
    assert.ok(computeError(code).length > 10, code);
  }
  assert.match(computeError('LAB_TIMEOUT'), /부분 추정은 내지 않습니다/);
  assert.match(computeError('LAB_BUSY'), /다른 계산이 진행 중/);
});

test('the forms read text into the request, refuse what is not a list of numbers, and count seats from 1', () => {
  assert.deepEqual(parseNumberList('1, 2  3.5\n1e3', 9), [1, 2, 3.5, 1000]);
  for (const bad of ['', 'a', '1,,x', '1 2 3'.repeat(1) + ' x']) assert.equal(parseNumberList(bad, 9), null, bad);
  assert.equal(parseNumberList('1 2 3', 2), null);
  const field = readFieldIcmForm({ players: '100', totalChips: '10000', stacks: '300 150 80', hero: '2', prizes: '3000,2000,1200', models: 'range', samples: '' });
  assert.deepEqual(field, { ok: true, body: { players: 100, totalChips: 10000, table: { stacks: [300, 150, 80], hero: 1 }, prizes: [3000, 2000, 1200] } });
  const one = readFieldIcmForm({ players: '100', totalChips: '10000', stacks: '300 150 80', hero: '1', prizes: '3000', models: 'one', model: 'groups', groups: '50 40; 20 90', samples: '500', seed: '7' });
  assert.deepEqual(one.body.field, { model: 'groups', groups: [{ count: 50, stack: 40 }, { count: 20, stack: 90 }] });
  assert.deepEqual([one.body.models, one.body.samples, one.body.seed], ['one', 500, 7]);
  for (const bad of [{ players: 'x' }, { totalChips: '' }, { stacks: '1 x' }, { prizes: '' }, { hero: '9' }, { samples: '1.5' }]) {
    const read = readFieldIcmForm({ players: '100', totalChips: '10000', stacks: '300 150', hero: '1', prizes: '3000', models: 'range', ...bad });
    assert.equal(read.ok, false, JSON.stringify(bad));
    assert.ok(read.message.length > 5);
  }
  const game = readFgsForm({ stacks: '1000 1000 1000', prizes: '50 30 20', blinds: '50 100; 100 200 25', button: '3', depth: '2', samples: '', decision: true, hero: '2', hand: 'AKs', history: '1' });
  assert.deepEqual(game.body, { stacks: [1000, 1000, 1000], prizes: [50, 30, 20], blinds: [{ sb: 50, bb: 100, ante: 0 }, { sb: 100, bb: 200, ante: 25 }], button: 2, depth: 2, decision: { hero: 1, hand: 'AKs', history: '1' } });
  const many = (count) => Array.from({ length: count }, () => '50 100').join('; ');
  assert.equal(readFgsForm({ stacks: '1000 1000', prizes: '60 40', blinds: many(64), button: '1', depth: '1' }).ok, true);
  assert.equal(readFgsForm({ stacks: '1000 1000', prizes: '60 40', blinds: many(65), button: '1', depth: '1' }).ok, false);
  for (const bad of [{ blinds: '' }, { blinds: '50' }, { depth: '' }, { hand: 'XX' }, { history: '2' }, { hero: '0' }]) {
    assert.equal(readFgsForm({ stacks: '1000 1000', prizes: '60 40', blinds: '50 100', button: '1', depth: '1', decision: true, hero: '1', hand: 'AKs', history: '', ...bad }).ok, false, JSON.stringify(bad));
  }
});

test('review i1: a thin seat shows no numeric span, the signed difference is the one shown, a bad seat text is not the default seat, the spread default is 1', () => {
  // thin: neither the difference nor the span of the excess is a number
  const thin = fieldIcmView({ kind: 'models', ...estimateFieldModels({ players: 10, totalChips: 1000000, table: { stacks: [1, 1], hero: 0 }, prizes: [1000001, 1, 1, 1, 1, 1, 1, 1, 1, 1], samples: 1000, seed: 1 }) });
  assert.ok(thin.range.some((row) => row.diff === null));
  for (const row of thin.range.filter((r) => r.diff === null)) assert.equal(row.span, '—');
  // the sign of the shown difference is the model difference (spread minus equal), whatever its absolute value
  const sampled = estimateFieldModels({ players: 10, totalChips: 100, table: { stacks: [10, 10], hero: 0 }, prizes: [1000000, 1], samples: 1000, seed: 1 });
  const shown = fieldIcmView({ kind: 'models', ...sampled }).range;
  sampled.modelRange.forEach((row, i) => {
    if (sampled.spread.seats[i].thin) return;
    const want = String(Number(row.diff.toPrecision(6)));
    assert.ok(shown[i].diff.includes(`차이(퍼진−같은 폭) ${want} ± `), `${shown[i].diff} should start with the signed ${want}`);
  });
  assert.ok(sampled.modelRange.some((row, i) => !sampled.spread.seats[i].thin && row.diff < 0), 'the fixture has a seat whose difference is negative');
  // a seat text that is not a whole number is an error, not seat one; only an empty field is the default
  const base = { players: '100', totalChips: '10000', stacks: '300 150 80', prizes: '3000', models: 'range' };
  for (const hero of ['-2', '1.5', 'a', '0']) assert.equal(readFieldIcmForm({ ...base, hero }).ok, false, `hero ${hero}`);
  assert.equal(readFieldIcmForm({ ...base, hero: '' }).body.table.hero, 0);
  const game = { stacks: '1000 1000', prizes: '60 40', blinds: '50 100', depth: '1' };
  for (const button of ['2.5', '-1', 'x', '0']) assert.equal(readFgsForm({ ...game, button }).ok, false, `button ${button}`);
  assert.equal(readFgsForm({ ...game, button: '' }).body.button, 0);
  // one spread model with the coefficient left empty asks for the default 1 the form promises
  assert.deepEqual(readFieldIcmForm({ ...base, hero: '1', models: 'one', model: 'spread', cv: '' }).body.field, { model: 'spread', cv: 1 });
  assert.deepEqual(readFieldIcmForm({ ...base, hero: '1', models: 'one', model: 'spread', cv: '0.5' }).body.field, { model: 'spread', cv: 0.5 });
});

test('review i1: depth 0 has its own note and assumptions (nothing about sampling or push/fold play), and the two horizons of a decision are not exchanged', () => {
  const zero = fgsView({ kind: 'fgs', ...fgs({ ...FGS, depth: 0 }) });
  assert.deepEqual(zero.notes, [FGS_DEPTH0_NOTE_KO]);
  assert.ok(!zero.notes.includes(FGS_NOTE_KO));
  assert.doesNotMatch(`${zero.notes.join('')}${zero.assumptions.join('')}`, /표본으로 잰|균형 정책/);
  assert.match(zero.notes[0], /증명이 아닙니다/);
  const decision = fgsDecision({ ...FGS, depth: 2, samples: 300, hero: 0, hand: 'AKs', history: '' });
  assert.notEqual(decision.afterOneHand.gain.value, decision.afterDepth.gain.value);
  const view = fgsView({ kind: 'fgsDecision', ...decision });
  const sig6 = (v) => String(Number(v.toPrecision(6)));
  assert.ok(view.horizons[0].gain.text.startsWith(sig6(decision.afterOneHand.gain.value)), view.horizons[0].gain.text);
  assert.ok(view.horizons[1].gain.text.startsWith(sig6(decision.afterDepth.gain.value)), view.horizons[1].gain.text);
  assert.ok(view.horizons[0].fold.text.startsWith(sig6(decision.afterOneHand.fold.value)));
  assert.ok(view.horizons[1].shove.text.startsWith(sig6(decision.afterDepth.shove.value)));
  assert.match(view.horizons[0].title, /한 핸드 뒤/);
  assert.match(view.horizons[1].title, /깊이 2 뒤/);
});

test('a depth-0 answer carries no resolution and is shown as the exact values, not judged by the resolution rule', () => {
  const answer = fgs({ ...FGS, depth: 0 });
  assert.ok(answer.values.every((row) => !('resolution' in row)), 'the contract of depth 0');
  const view = fgsView({ kind: 'fgs', ...answer });
  assert.equal(view.exact, true);
  assert.deepEqual(view.values.map((row) => row.cell), answer.values.map((row) => ({ text: String(row.value), gray: false, note: null })));
});

test('review i2: a sampled estimate has the decimals its error needs, an exact value is in full, a share keeps a positive error, and the resolution is told', () => {
  // a value of a billion with an error of 0.1 is not shown as a rounded billion; fold and shove differ by the gain that is shown
  const big = fgs({ ...FGS, prizes: [1000000030, 1000000010, 1000000000], depth: 1, samples: 100, seed: 1 });
  const view = fgsView({ kind: 'fgs', ...big });
  big.values.forEach((row, i) => {
    const shown = Number(view.values[i].cell.text.split(' ± ')[0]);
    assert.ok(Math.abs(shown - row.value) <= row.se, `${view.values[i].cell.text} is within one standard error of ${row.value}`);
  });
  assert.match(view.values[0].cell.text, /^\d{10}\.\d+ ± /);
  // two exact depth-0 answers that differ are shown as two different texts
  const a = fgsView({ kind: 'fgs', ...fgs({ ...FGS, stacks: [1000001, 1000000], prizes: [2000001], depth: 0 }) });
  const b = fgsView({ kind: 'fgs', ...fgs({ ...FGS, stacks: [1000000, 1000000], prizes: [2000001], depth: 0 }) });
  assert.notEqual(a.values[0].cell.text, b.values[0].cell.text);
  assert.equal(a.values[0].cell.text, String(fgs({ ...FGS, stacks: [1000001, 1000000], prizes: [2000001], depth: 0 }).values[0].value), 'read back to the same number');
  // a positive error is never shown as 0.000%
  const small = estimateFieldIcm({ players: 10, totalChips: 100, table: { stacks: [10, 10], hero: 0 }, prizes: [1000001, ...Array.from({ length: 9 }, () => 1000000)], field: { model: 'spread', cv: 1 }, samples: 1024, seed: 1 });
  assert.ok(small.seats[0].equity.se > 0);
  const shown = fieldIcmView({ kind: 'field', ...small }).sections[0].seats[0].share;
  assert.doesNotMatch(shown, /± 0\.0+%/, shown);
  // the resolution of a sampled value is told with it (and of both horizons of a decision)
  const stacks = fgsView({ kind: 'fgs', ...fgs({ ...FGS, stacks: [50, 50, 50], prizes: [100], blinds: [{ sb: 1, bb: 2, ante: 0 }], depth: 1, samples: 100 }) });
  assert.ok(stacks.values.every((row) => /해상도 /.test(row.cell.note ?? '')), JSON.stringify(stacks.values[0]));
  const decision = fgsView({ kind: 'fgsDecision', ...fgsDecision({ ...FGS, hero: 0, hand: 'AKs', history: '' }) });
  assert.ok(decision.horizons.every((h) => /해상도 /.test(h.fold.note ?? '') && /해상도 /.test(h.shove.note ?? '')));
});

test('review i2: an exact answer without a guaranteed prize is written in full too: the seats, their stacks and the field', () => {
  const closed = estimateFieldIcm({ players: 10, totalChips: 33333333, table: { stacks: [1234567, 7654321], hero: 0 }, prizes: [1000003] });
  assert.equal(closed.method, 'closed-form');
  const view = fieldIcmView({ kind: 'field', ...closed }).sections[0];
  assert.equal(view.field, `필드 8명의 합: ${closed.fieldEquity.value} (정확)`);
  closed.seats.forEach((seat, i) => { assert.equal(view.seats[i].value, `${seat.equity.value} (정확)`); assert.equal(view.seats[i].stack, String(seat.stack)); });
});

test('review i2: a large guaranteed prize leaves the decomposition, and the total only when it reads back exactly', () => {
  const F = 2 ** 45;
  const answer = estimateFieldIcm({ players: 10, totalChips: 1000008, table: { stacks: [500000, 500000], hero: 0 }, prizes: [F + 1, F + 1, F, F, F, F, F, F, F, F] });
  const view = fieldIcmView({ kind: 'field', ...answer });
  for (const row of view.sections[0].seats) {
    const seat = answer.seats[row.seat - 1];
    const lossy = seat.equity.value - answer.floor !== seat.equity.excess;
    assert.equal(/합계/.test(row.value) && !/합계는 보이지 않습니다/.test(row.value), !lossy, row.value);
    if (lossy) assert.ok(!row.value.includes(String(seat.equity.value)), 'the lossy total is not written');
  }
});

test('review i3: the columns of a decision never contradict their own gain, a positive error is never written as zero, an exact range is in full', () => {
  // zero observed variance: the fold is written as it is, not rounded to where it looks equal to the shove
  const d = fgsDecision({ ...FGS, stacks: [1000, 1000], prizes: [1000001, 1000000], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, hero: 0, hand: '72o', history: '', depth: 1, samples: 5000, seed: 1 });
  const view = fgsView({ kind: 'fgsDecision', ...d });
  const shownOf = (cell) => Number(cell.text.split(' ± ')[0]);
  [[d.afterOneHand, view.horizons[0]], [d.afterDepth, view.horizons[1]]].forEach(([h, row]) => {
    assert.equal(Math.sign(shownOf(row.fold) - shownOf(row.shove)), Math.sign(h.fold.value - h.shove.value), `${row.fold.text} against ${row.shove.text}`);
  });
  assert.equal(view.horizons[0].fold.text, String(d.afterOneHand.fold.value));
  // a share and its error that fixed decimals would erase are written in scientific notation
  const F = 2 ** 49;
  const tiny = estimateFieldIcm({ players: 10, totalChips: 1000, table: { stacks: [483, 100], hero: 0 }, prizes: [F + 1, ...Array(9).fill(F)], field: { model: 'spread', cv: 1 }, samples: 1024, seed: 1 });
  assert.ok(tiny.seats[0].equity.se / tiny.pool * 100 < 1e-14 && tiny.seats[0].equity.se > 0);
  const share = fieldIcmView({ kind: 'field', ...tiny }).sections[0].seats[0].share;
  assert.doesNotMatch(share, /± 0\.0+%/, share);
  assert.match(share, /± \d\.\d{3}e-\d+%/, share);
  const winner = estimateFieldModels({ players: 10, totalChips: 100000000, table: { stacks: [1, 12345678], hero: 0 }, prizes: [100000000] });
  const out = fieldIcmView({ kind: 'models', ...winner });
  assert.doesNotMatch(out.sections[0].seats[0].share, /^0\.0+%$/, 'a one-chip seat has a positive share');
  assert.match(out.sections[0].seats[0].share, /e-/);
  // an exact range is the exact values of its endpoints, the same as the seats above it
  assert.equal(out.range[1].span, `초과분 ${winner.modelRange[1].low} … ${winner.modelRange[1].high}`);
  assert.equal(winner.modelRange[1].low, 12345678);
  assert.match(out.range[1].span, /12345678 … 12345678/);
});

test('review i3: a value whose error is below the resolution is written as it is, with its qualification', () => {
  const answer = { kind: 'fgs', depth: 1, samples: 50, seed: 1, values: [{ seat: 0, value: 1000000.475, se: 1e-13, resolution: 1e-12 }, { seat: 1, value: 1000000.475, se: 0, resolution: 1e-12 }],
    solves: 1, unconverged: 0, truncated: { range: [0], policySet: [0] }, lowCoverage: false, outsideModel: 0, decisionVisits: 0, assumptions: [] };
  const view = fgsView(answer);
  assert.deepEqual(view.values.map((row) => row.cell.text), ['1000000.475', '1000000.475']);
  assert.match(view.values[0].cell.note, /double 해상도/);
  assert.match(view.values[1].cell.note, /관측된 분산 0/);
});

test('review i4: fold and shove share their decimals: the order they show is the order they have, equal stay equal; a rate or a share is never rounded to a boundary', () => {
  const base = { ...FGS, prizes: [1000001, 1000000], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, hero: 0, hand: 'T2o', history: '', depth: 1, samples: 100, seed: 1 };
  for (const [stacks, blinds] of [[[1001, 1001], base.blinds], [[11100, 11100], [{ sb: 550, bb: 1100, ante: 0 }]], [[999, 1000], [{ sb: 49, bb: 100, ante: 0 }]]]) {
    const prizes = stacks[0] === 999 ? [1000000001, 1000000000] : base.prizes;
    const d = fgsDecision({ ...base, stacks, blinds, prizes });
    const view = fgsView({ kind: 'fgsDecision', ...d });
    [[d.afterOneHand, view.horizons[0]], [d.afterDepth, view.horizons[1]]].forEach(([h, row]) => {
      const a = Number(row.fold.text.split(' ± ')[0]);
      const b = Number(row.shove.text.split(' ± ')[0]);
      assert.equal(Math.sign(a - b), Math.sign(h.fold.value - h.shove.value), `${stacks}: ${row.fold.text} against ${row.shove.text} (${h.fold.value} / ${h.shove.value})`);
    });
  }
  const same = fgsView({ kind: 'fgsDecision', ...fgsDecision({ ...base, stacks: [11100, 11100], blinds: [{ sb: 550, bb: 1100, ante: 0 }] }) }).horizons[0];
  assert.equal(same.fold.text.split(' ± ')[0], same.shove.text.split(' ± ')[0], 'two equal estimates are shown equal');
  // the rate of decisions the model has no row for: one in 3320 is not 0.0%
  const rare = fgs({ ...FGS, stacks: [2500, 2500, 20000], prizes: [50, 30, 20], blinds: [{ sb: 50, bb: 100, ante: 0 }], button: 0, depth: 1, samples: 1500, seed: 1 });
  assert.ok(rare.outsideModel > 0 && rare.outsideModel < 0.0005);
  assert.ok(fgsView({ kind: 'fgs', ...rare }).diagnostics.some((line) => /정책 행이 없는 비율: \d\.\d{3}e-\d+%/.test(line)));
  // an exact share just below the whole is not the whole
  const near = fieldIcmView({ kind: 'field', ...estimateFieldIcm({ players: 10, totalChips: 100000000, table: { stacks: [99999990, 1], hero: 0 }, prizes: [100000000] }) }).sections[0].seats;
  assert.equal(near[0].share, '99.99999%');
  assert.match(near[1].share, /^1\.000e-6%$/);
});

test('review i5: an unresolved difference is not made visible by more digits, a mixed exact and sampled range keeps its exact end, the field total is not given when it is lossy, and each truncation count is its own', () => {
  const base = { ...FGS, prizes: [50, 30], blinds: [{ sb: 550, bb: 1100, ante: 0 }], button: 0, hero: 0, hand: 'T2o', history: '', depth: 1, samples: 100, seed: 1, stacks: [11100, 11100] };
  const d = fgsDecision(base);
  assert.equal(d.afterOneHand.gain.resolved, false);
  const row = fgsView({ kind: 'fgsDecision', ...d }).horizons[0];
  assert.equal(row.fold.text.split(' ± ')[0], row.shove.text.split(' ± ')[0], `${row.fold.text} / ${row.shove.text}`);
  assert.ok(row.fold.text.split(' ± ')[0].length < 14, 'no digits of the numerical noise');
  // a mixed range: the exact model's end is written as it is, and the two ends read as two
  const mixed = estimateFieldModels({ players: 10, totalChips: 10000000, table: { stacks: [5000004], hero: 0 }, prizes: [1000001, ...Array(9).fill(1)], samples: 1000, seed: 20 });
  assert.equal(mixed.equal.method === 'exact' || mixed.equal.method === 'closed-form', true);
  assert.equal(mixed.spread.method, 'monte-carlo');
  const range = fieldIcmView({ kind: 'models', ...mixed }).range[0];
  const ends = range.span.replace('초과분 ', '').split(' … ');
  assert.notEqual(ends[0], ends[1], range.span);
  assert.ok(ends.includes(String(mixed.equal.seats[0].equity.excess)), `the exact end is in full: ${range.span}`);
  // the field's total, when subtracting the guaranteed prizes leaves nothing of the excess, is not given
  const F = 2 ** 45;
  const lossy = estimateFieldIcm({ players: 10, totalChips: 1000008, table: { stacks: [500000, 500000], hero: 0 }, prizes: [F + 1, F + 1, F, F, F, F, F, F, F, F] });
  const line = fieldIcmView({ kind: 'field', ...lossy }).sections[0].field;
  assert.match(line, /합계는 보이지 않습니다/);
  assert.ok(!line.includes(String(lossy.fieldEquity.value)), line);
  assert.ok(line.includes(String(lossy.fieldEquity.excess)), 'its excess is kept');
  // the two truncation counts have their own numerators
  const pilot = { ...FGS, stacks: [800, 800, 800], blinds: [{ sb: 50, bb: 100, ante: 0 }, { sb: 1, bb: 2, ante: 0 }], depth: 2, samples: 100 };
  const rangeOnly = fgs(pilot);
  assert.deepEqual([rangeOnly.truncated.range.reduce((a, b) => a + b, 0), rangeOnly.truncated.policySet.reduce((a, b) => a + b, 0)], [100, 0]);
  const lines = fgsView({ kind: 'fgs', ...rangeOnly }).diagnostics;
  assert.match(lines[0], /범위 밖.*: 100\/100/);
  assert.match(lines[1], /정책 집합.*: 0\/100/);
  const solvesOnly = fgs({ ...FGS, depth: 2, samples: 100, maxSolves: 1 });
  assert.deepEqual([solvesOnly.truncated.range.reduce((a, b) => a + b, 0), solvesOnly.truncated.policySet.reduce((a, b) => a + b, 0)], [0, 99]);
  const second = fgsView({ kind: 'fgs', ...solvesOnly }).diagnostics;
  assert.match(second[0], /범위 밖.*: 0\/100/);
  assert.match(second[1], /정책 집합.*: 99\/100/);
});

test('review i6: an unresolved gain shows one point estimate for fold and shove whatever the rounding boundary; mixed-range endpoints stay ordered, distinct and nonzero where they are', () => {
  const base = { ...FGS, stacks: [50000, 50000], prizes: [25], blinds: [{ sb: 2511, bb: 4900, ante: 0 }], button: 0, hero: 0, hand: 'T2o', history: '', depth: 1, samples: 100, seed: 1 };
  const d = fgsDecision(base);
  const rows = fgsView({ kind: 'fgsDecision', ...d }).horizons;
  [d.afterOneHand, d.afterDepth].forEach((h, i) => {
    assert.equal(h.gain.resolved, false);
    assert.equal(rows[i].fold.text.split(' ± ')[0], rows[i].shove.text.split(' ± ')[0], `${rows[i].fold.text} / ${rows[i].shove.text}`);
  });
  const ends = (models) => fieldIcmView({ kind: 'models', ...models }).range[0].span.replace('초과분 ', '').split(' … ').map(Number);
  const check = (request) => {
    const models = estimateFieldModels(request);
    const [a, b] = ends(models);
    const row = models.modelRange[0];
    assert.ok(row.low < row.high, 'the fixture has two endpoints');
    assert.ok(a < b, `${a} < ${b}`);
    return fieldIcmView({ kind: 'models', ...models }).range[0];
  };
  const tiny = check({ players: 10, totalChips: 66, table: { stacks: [11], hero: 0 }, prizes: [2, ...Array(9).fill(1)], samples: 1038, seed: 1 });
  assert.doesNotMatch(tiny.diff, /\) 0 ± /, `a difference that is not zero is not written as 0: ${tiny.diff}`);
  check({ players: 10, totalChips: 1000000000000000, table: { stacks: [268731268731269], hero: 0 }, prizes: [2, ...Array(9).fill(1)], samples: 1001, seed: 0 });
  check({ players: 10, totalChips: 1000001, table: { stacks: [500001], hero: 0 }, prizes: [1000002, ...Array(9).fill(1)], samples: 1000, seed: 20 });
});
