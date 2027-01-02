// The words of the precomputed library's tab (#577 PR-B): bundles and the batch, the report with what its numbers are of, one flop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { libraryBundleRows, libraryClassView, libraryCompareView, libraryConfigLabel, libraryConfigs, libraryDepths, libraryError, libraryFlopEnd, libraryMeasures, libraryNodeView, libraryOrigins, libraryPlace, libraryReportView, libraryRunView,
  libraryValueText, libraryWhole, LIBRARY_BOUND_STAR_KO, LIBRARY_ESTIMATE_KO, LIBRARY_STAR_KO } from '../server/drill-public/lab-format.js';

const CONFIG = { id: 'btn-bb-srp-20-light', name: 'BTN 대 BB 싱글레이즈 20BB light', depth: 20, tree: 'light', icm: false, positions: ['BB', 'BTN'], aggressor: 1, pot: 5.5, stack: 17.5 };
const NODES = [
  { path: [], player: 0, pot: 5.5, toCall: 0, commit: [0, 0], base: 0, actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 2.75 }], from: -1, by: -1, reach: 1, overall: [0.995, 0.005], worth: { how: 'one', action: 0, value: 2.1 },
    classes: [{ cls: 'AA', share: 0.02, value: null, freq: [1, 0], ev: [4.5, null] }] },
  { path: [0], player: 1, pot: 5.5, toCall: 0, commit: [0, 0], base: 0, actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 2.75 }], from: 0, by: 0, reach: 0.995, overall: [0.4, 0.6], worth: { how: 'mixed', value: 3.25 }, classes: [] },
  { path: [0, 1], player: 0, pot: 8.25, toCall: 2.75, commit: [0, 2.75], base: 0, actions: [{ kind: 'fold', to: null }, { kind: 'call', to: 2.75 }, { kind: 'raise', to: 9.35 }], from: 1, by: 1, reach: 0.0004, overall: null, worth: null, classes: [] },
];
const rate = (value, reached = 1) => ({ rate: value, reached });
const sums = (more = {}) => ({ first: { ...rate(0.012), sizes: [{ kind: 'bet', to: 2.75, rate: 1, reached: 0.012 }] },
  checked: { ...rate(0.6134, 0.988), sizes: [{ kind: 'bet', to: 2.75, rate: 0.8, reached: 0.5 }, { kind: 'allin', to: 17.5, rate: 0.2, reached: 0.1 }] },
  checkRaise: rate(0.105, 0.6), ev: [{ value: 2.256, mixed: 0.95, one: 0.05, none: 0 }, { value: 3.244, mixed: 0.9, one: 0.02, none: 0.08 }], ...more });
const REPORT = { set: 'fs1-25', flops: 25, errors: { all: { usual: 3.2, worst: 5.4 }, groups: { usual: 2.8, worst: 10.1 }, value: 0.28 }, all: sums(),
  groups: [{ by: 'suit', key: 'mono', flops: 2, few: true }, { by: 'high', key: 'JT', flops: 7, ...sums() }],
  rows: [{ flop: 'Tc8d3c', share: 0.043, gapShare: 0.0029, iterations: 120, ...sums({ checkRaise: null, first: { ...rate(null, 0), sizes: [] } }) }], accuracy: { most: 0.0041, mean: 0.0028, unconverged: 1 } };
const TOLD = { config: CONFIG, source: { kind: 'chart', id: 'local-preflop-baseline', version: '3.0.0', spotKeys: ['a'] }, report: REPORT };

test('a bundle says how much of it there is, how long the whole takes, and what the button does', () => {
  const rows = libraryBundleRows([{ id: 'base', name: '기본', after: null, hours: [5.61, 7.17], total: 735, have: 0 }, { id: 'icm-20', name: '토너먼트', after: null, hours: [1.52, 11.6], total: 49, have: 3 },
    { id: 'base-95', name: '늘리기', after: 'base', hours: [0.2, 0.9], total: 1425, have: 1425 }, { id: 'more', name: '더', after: 'base', hours: [0.001, 0.5], total: 5, have: 1 }]);
  assert.deepEqual(rows.map(({ id, action }) => [id, action]), [['base', '풀기'], ['icm-20', '이어서 풀기'], ['base-95', null], ['more', '이어서 풀기']]);
  assert.equal(rows[0].text, '기본 — 735개 가운데 0개 있음 · 모두 푸는 데 약 5.6시간~7.2시간(참고 장비에서 잰 어림)');
  assert.equal(rows[1].text, '토너먼트 — 49개 가운데 3개 있음 · 모두 푸는 데 약 1.5시간~12시간(참고 장비에서 잰 어림)');
  assert.equal(rows[2].text, '늘리기 — 1425개 가운데 1425개 있음');
  assert.match(rows[3].text, /약 1분~30분\(참고 장비에서 잰 어림, 앞 묶음은 뺀 시간\)$/);
  const hours = (...both) => /약 (.*)\(참고/.exec(libraryBundleRows([{ id: 'one', name: '하나', after: null, hours: both, total: 5, have: 0 }])[0].text)[1];
  assert.deepEqual([hours(0.995, 1), hours(0.7, 9.44), hours(10, 10.4), hours(0.9959, 9.96)], ['60분~1시간', '42분~9.4시간', '10시간~10시간', '60분~10시간']);
});

test('the batch: how it stands, why it waits, how it ended, and what it passed over', () => {
  const names = { bundles: [{ id: 'base', name: '기본' }], configs: [{ id: 'one', name: '하나' }] };
  const run = { bundle: 'base', state: 'running', code: null, waiting: null, done: 3, total: 735, skipped: [], failed: 0, leftMs: 2.5 * 3600_000, basis: 'reference' };
  const line = (more) => libraryRunView({ ...run, ...more }, names).line;
  assert.deepEqual(libraryRunView(null), { line: '', notes: [] });
  assert.deepEqual(libraryRunView(run, names).notes, []);
  assert.match(libraryRunView({ ...run, failed: 1 }, names).notes[0], /^1개는 풀지 못했습니다/);
  assert.equal(line({}), '기본 — 735개 가운데 3개 있음 · 푸는 중 · 남은 시간 약 2.5시간(참고 장비에서 잰 어림)');
  assert.match(line({ basis: 'measured' }), /약 2\.5시간\(이 장비에서 잰 속도로\)$/);
  const waits = ['game', 'place', 'locked'].map((waiting) => line({ state: 'waiting', waiting }));
  assert.equal(new Set(waits).size, 3);
  assert.match(waits[0], /비정상으로 끝난 게임의 락/);
  const ends = ['USER', 'CODE_CHANGED', 'SOLVER', 'STUCK', 'DISK', 'FULL'].map((code) => line({ state: code === 'USER' || code === 'CODE_CHANGED' ? 'stopped' : 'failed', code }));
  assert.equal(new Set(ends).size, 6);
  for (const text of ends) { assert.match(text, /푼 것은 남아 있고/); assert.doesNotMatch(text, /남은 시간|undefined/); }
  assert.match(line({ state: 'done' }), /끝까지 풀었습니다\.$/);
  assert.deepEqual(libraryRunView({ ...run, failed: 2, skipped: [{ config: 'one', items: 49, needGiB: 5.8, limitGiB: 3.2 }] }, names).notes,
    ['하나: 메모리가 모자라 49개를 건너뛰었습니다(필요 5.8GiB, 이 장비의 한도 3.2GiB).', '2개는 풀지 못했습니다. 다시 누르면 없는 것부터 풉니다.']);
  // Each that was passed over with its own name and numbers, and the bundle that it is.
  const more = { bundles: [...names.bundles, { id: 'wide', name: '넓게' }], configs: [...names.configs, { id: 'two', name: '둘' }] };
  assert.deepEqual(libraryRunView({ ...run, bundle: 'wide', skipped: [{ config: 'one', items: 49, needGiB: 5.8, limitGiB: 3.2 }, { config: 'two', items: 7, needGiB: 9.1, limitGiB: 3.3 }] }, more),
    { line: '넓게 — 735개 가운데 3개 있음 · 푸는 중 · 남은 시간 약 2.5시간(참고 장비에서 잰 어림)',
      notes: ['하나: 메모리가 모자라 49개를 건너뛰었습니다(필요 5.8GiB, 이 장비의 한도 3.2GiB).', '둘: 메모리가 모자라 7개를 건너뛰었습니다(필요 9.1GiB, 이 장비의 한도 3.3GiB).'] });
  for (const how of [{ state: 'waiting', waiting: 'game' }, { state: 'done' }, { state: 'stopped', code: 'USER' }]) assert.match(libraryRunView({ ...run, ...how, bundle: 'wide', done: 8, total: 95 }, more).line, /^넓게 — 95개 가운데 8개 있음 · /, how.state);
});

test('a configuration has a report of the largest set that is whole; depths of the same kind are put side by side', () => {
  assert.deepEqual([{ 25: 24, 49: 24, 95: 24 }, { 25: 25, 49: 48, 95: 48 }, { 25: 25, 49: 49, 95: 60 }, { 25: 25, 49: 49, 95: 95 }].map(libraryWhole), [0, 25, 49, 95]);
  assert.equal(libraryConfigLabel({ name: '하나', have: { 25: 12, 49: 12, 95: 12 } }), '하나 · 아직 없음(25개 가운데 12개)');
  assert.equal(libraryConfigLabel({ name: '하나', have: { 25: 25, 49: 30, 95: 30 } }), '하나 · 플랍 25개');
  const whole = { 25: 25, 49: 25, 95: 25 };
  const configs = [['btn-bb-srp-100-light', 100, whole], ['btn-bb-srp-20-light', 20, whole], ['btn-bb-srp-40-light', 40, { 25: 3, 49: 3, 95: 3 }], ['btn-bb-srp-40-light-icm', 40, whole], ['btn-bb-srp-20-standard', 20, whole],
    ['sb-bb-srp-20-light', 20, whole]].map(([id, depth, have]) => ({ id, depth, have }));
  assert.deepEqual(libraryDepths(configs, 'btn-bb-srp-20-light').map(({ id }) => id), ['btn-bb-srp-20-light', 'btn-bb-srp-100-light']);
  assert.deepEqual(libraryDepths(configs, 'btn-bb-srp-40-light-icm').map(({ id }) => id), ['btn-bb-srp-40-light-icm']);
  assert.deepEqual(libraryDepths(configs, 'gone'), []);
  assert.deepEqual(libraryDepths(configs, 'btn-bb-srp-20-light', { all: true }).map(({ depth }) => depth), [20, 40, 100], 'whatever there is of them');
});

test('who bets on and who leads is told by who raised last before the flop', () => {
  const names = (positions, aggressor) => libraryMeasures({ positions, aggressor }).map(({ name }) => name);
  assert.deepEqual(names(['BB', 'BTN'], 1), ['BB 돈크 벳(첫 행동)', 'BTN 컨티뉴에이션 벳(체크를 받은 뒤)', 'BB 체크레이즈(체크하고 레이즈할 수 있는 벳을 받은 뒤)']);
  assert.deepEqual(names(['SB', 'BB'], 0).slice(0, 2), ['SB 컨티뉴에이션 벳(첫 행동)', 'BB 벳(체크를 받은 뒤)']);
});

test('a report says what it is of, and every number with what it is a share of', () => {
  const view = libraryReportView(TOLD);
  assert.equal(view.title, 'BTN 대 BB 싱글레이즈 20BB light · 플랍 25개');
  const text = view.lines.join('\n');
  for (const said of [/플랍 25개가 1,755개를 대신/, /보통 3\.2%p, 클 때 5\.4%p/, /작은 게임 둘\(BTN 대 BB 싱글레이즈 5BB, 3벳 20BB\)에서만 재었습니다/, /다시 고르기를 열여섯 번/, /질감별 베팅 빈도의 차이는 이 묶음으로 보통 2\.8%p, 클 때 10\.1%p/, /BB의 값은 팟의 0\.28% 안에서/, /체크레이즈와 크기의 차이는 재지 않았습니다/, /스택이 얕으면 올인이 더해지거나/, /가장 큰 플랍 0\.41%, 평균 0\.28%/, /덜 풀린 플랍이 1개/,
    /local-preflop-baseline@3\.0\.0/, /보정되지 않음/, /100BB 기준표 그대로/, /벳 50%/]) assert.match(text, said);
  assert.doesNotMatch(text, /상금/);
  assert.deepEqual(view.all.rows, [['BB 돈크 벳(첫 행동)', '1.2%', '100.0%', '벳 2.75BB(팟의 50%) 100%'], ['BTN 컨티뉴에이션 벳(체크를 받은 뒤)', '61.3%', '98.8%', '벳 2.75BB(팟의 50%) 80% · 올인 17.5BB 20%'],
    ['BB 체크레이즈(체크하고 레이즈할 수 있는 벳을 받은 뒤)', '10.5%', '60.0%', '—']]);
  assert.deepEqual(view.values, ['BB의 값: 2.26BB — 플랍 무게의 95.0%는 섞은 전략의 값, 5.0%는 모든 패가 한 행동만 한다고 친 값, 0.0%는 값 없음',
    'BTN의 값: 3.24BB — 플랍 무게의 90.0%는 섞은 전략의 값, 2.0%는 모든 패가 한 행동만 한다고 친 값, 8.0%는 값 없음']);
  // (The first to act has one size here, which the table above says; the other has two, and which was chosen is said of each.)
  assert.deepEqual(view.groups.heads, ['질감', '플랍', 'BB 돈크 벳(첫 행동)', 'BTN 컨티뉴에이션 벳(체크를 받은 뒤)', '그 크기(팟의 %와 고른 몫)', 'BB 체크레이즈(체크하고 레이즈할 수 있는 벳을 받은 뒤)']);
  assert.deepEqual(view.groups.rows, [['한 무늬', '2개', '표본 적음', '—', '—', '—'], ['J·T 하이', '7개', '1.2%', '61.3%', '50% 80 · 올인 20', '10.5%']]);
  assert.deepEqual(view.flops.rows, [{ flop: 'Tc8d3c', cells: ['4.3%', '거의 이르지 않음', '61.3%', '50% 80 · 올인 20', '레이즈할 수 없음', '2.26*', '3.24*', '0.29%'] }]);
  assert.deepEqual(view.flops.heads, ['플랍', '대표하는 몫', ...view.groups.heads.slice(2), 'BB의 값', 'BTN의 값', '착취 가능성']);
  // Each flop with what is its own, and each size of a bet with its own.
  const sizes = [{ kind: 'bet', to: 1.815, rate: 0.7, reached: 0.35 }, { kind: 'bet', to: 4.125, rate: 0.3, reached: 0.15 }];
  const more = libraryReportView({ ...TOLD, report: { ...REPORT, all: sums({ first: { ...rate(0.5), sizes }, checkRaise: null }), rows: [REPORT.rows[0], { flop: 'AsKd2c', share: 0.021, gapShare: 0.0017, iterations: 80,
    ...sums({ first: { ...rate(0.5), sizes }, ev: [{ value: 1, mixed: 1, one: 0, none: 0 }, { value: null, mixed: 0, one: 0, none: 1 }] }) }] } });
  assert.deepEqual(more.flops.rows, [{ flop: 'Tc8d3c', cells: ['4.3%', '거의 이르지 않음', '—', '61.3%', '50% 80 · 올인 20', '레이즈할 수 없음', '2.26*', '3.24*', '0.29%'] },
    { flop: 'AsKd2c', cells: ['2.1%', '50.0%', '33% 70 · 75% 30', '61.3%', '50% 80 · 올인 20', '10.5%', '1.00', '—', '0.17%'] }]);
  assert.deepEqual([more.all.rows[0], more.all.rows[2]], [['BB 돈크 벳(첫 행동)', '50.0%', '100.0%', '벳 1.82BB(팟의 33%) 70% · 벳 4.13BB(팟의 75%) 30%'], ['BB 체크레이즈(체크하고 레이즈할 수 있는 벳을 받은 뒤)', '레이즈할 수 없음', '—', '—']]);
  const plainly = libraryReportView({ ...TOLD, report: { ...REPORT, all: sums({ checked: sums().first }), groups: [{ by: 'high', key: 'JT', flops: 7, ...sums({ checked: sums().first }) }] } });
  assert.deepEqual([plainly.groups.heads.length, plainly.groups.rows], [5, [['J·T 하이', '7개', '1.2%', '1.2%', '10.5%']]], 'one size is no choice');
  const seldom = { rate: 0.5, reached: 0.1, sizes: [{ kind: 'bet', to: 1.815, rate: null, reached: 0 }, { kind: 'bet', to: 4.125, rate: 0.666, reached: 0.1 }] };
  assert.equal(libraryReportView({ ...TOLD, report: { ...REPORT, groups: [{ by: 'high', key: 'JT', flops: 7, ...sums({ checked: seldom }) }] } }).groups.rows[0][4], '33% — · 75% 67');
  assert.equal(libraryReportView({ ...TOLD, report: { ...REPORT, all: sums({ checked: seldom }) } }).all.rows[1][3], '벳 1.82BB(팟의 33%) — · 벳 4.13BB(팟의 75%) 67%');
  assert.equal(view.flops.starred, true);
  // The star is of a value that is there and was read as if every hand took one action, in any row and of either player.
  const stars = (...evs) => { const { flops } = libraryReportView({ ...TOLD, report: { ...REPORT, rows: evs.map((ev) => ({ ...REPORT.rows[0], ev })) } }); return [flops.starred, flops.rows.map(({ cells }) => cells.slice(-3, -1))]; };
  const [plain, star, none] = [{ value: 1.5, one: 0 }, { value: 2, one: 1 }, { value: null, one: 1 }];
  assert.deepEqual(stars([plain, plain], [plain, plain]), [false, [['1.50', '1.50'], ['1.50', '1.50']]]);
  assert.deepEqual(stars([plain, plain], [plain, star]), [true, [['1.50', '1.50'], ['1.50', '2.00*']]]);
  assert.deepEqual(stars([plain, none]), [false, [['1.50', '—']]]);
  assert.deepEqual(stars([star, none], [plain, plain]), [true, [['2.00*', '—'], ['1.50', '1.50']]]);
  // A size is told by its share of the pot, to the nearest.
  const sized = libraryReportView({ ...TOLD, report: { ...REPORT, all: sums({ first: { ...rate(0.5), sizes: [{ kind: 'bet', to: 3.66, rate: 1, reached: 0.5 }] } }) } });
  assert.equal(sized.all.rows[0].at(-1), '벳 3.66BB(팟의 67%) 100%');
  for (const table of [view.all, view.groups]) for (const row of table.rows) assert.equal(row.length, table.heads.length);
  assert.equal(view.flops.rows[0].cells.length + 1, view.flops.heads.length);
  const deep = libraryReportView({ ...TOLD, config: { ...CONFIG, depth: 100, icm: true }, report: { ...REPORT, accuracy: { most: 0.003, mean: 0.0028, unconverged: 0 } } });
  assert.doesNotMatch(deep.lines.join('\n'), /그대로라|덜 풀린/);
  assert.match(deep.lines.join('\n'), /상금 50·30·20%를 다투는 한 가지 경우만/);
  assert.match(deep.values[0], /상금 등가 BB/);
  // How well a flop was solved is a share of the pot in chips, and of what the pot is worth to each player where prizes are played for.
  const own = '균형까지의 거리(두 사람의 이득을 저마다 시작 팟의 자기 상금 가치로 나눈 것의 평균)';
  assert.deepEqual([view, deep].map(({ lines, flops }) => [lines[2], flops.heads.at(-1)]), [['푼 정확도: 착취 가능성(시작 팟 대비) 가장 큰 플랍 0.41%, 평균 0.28%. 덜 풀린 플랍이 1개 있습니다.', '착취 가능성'],
    [`푼 정확도: ${own} 가장 큰 플랍 0.30%, 평균 0.28%.`, '균형까지의 거리']]);
  const end = { gapShare: 0.00281, iterations: 140 };
  assert.deepEqual([false, true].map((icm) => libraryFlopEnd({ config: { ...CONFIG, icm }, end })), ['착취 가능성(시작 팟 대비)', own].map((name) => `${name} 0.28% · 반복 140번. 이 컴퓨터에서 푼 것으로 냈습니다.`));
  // What came in a file that somebody else made is said to be that, wherever it is shown.
  const file = 'a'.repeat(64);
  const unchecked = '가져온 파일의 값은 다시 풀어 확인하지 않았습니다.';
  const where = ['이 컴퓨터에서 푼 것으로 냈습니다.', `가져온 파일(${file.slice(0, 12)})로 냈습니다. ${unchecked}`];
  assert.deepEqual([null, file].map((from) => libraryFlopEnd({ config: CONFIG, end, from })), where.map((line) => `착취 가능성(시작 팟 대비) 0.28% · 반복 140번. ${line}`));
  assert.deepEqual([null, file].map((from) => libraryReportView({ ...TOLD, from }).lines[1]), where);
  // (A service of before imported files says nothing of where.)
  assert.equal(libraryReportView(TOLD).lines[1], where[0]);
  assert.deepEqual([null, file, undefined].map((from) => libraryCompareView([{ ...TOLD, from }, { ...TOLD, from }]).lines[1]), [...where, where[0]]);
});

test('of several imported files each has its own name, and its own counts of every configuration', () => {
  const local = (...when) => new Date(...when).getTime();
  // (Two that came within a minute, with as many items: their names still differ.)
  const twins = ['0123456789abcdef', '9123456789abcdef'].map((id) => ({ id, at: local(2027, 0, 2, 13, 45), items: 7, have: {} }));
  assert.deepEqual(libraryOrigins(twins).slice(1).map(([, name]) => name), ['0123456789ab', '9123456789ab'].map((name) => `가져온 파일 ${name} · 2027-01-02 13:45 · 항목 7개`));
  const imports = [{ id: 'b', at: local(2026, 11, 29, 3, 4), items: 51, have: { one: { 25: 25, 49: 30 } } }, { id: 'a', at: local(2027, 0, 2, 13, 45), items: 7, have: { two: { 25: 3, 49: 7 } } }];
  assert.deepEqual(libraryOrigins([]), [['', '이 컴퓨터에서 푼 것']]);
  assert.deepEqual(libraryOrigins(imports).slice(1), [['b', '가져온 파일 b · 2026-12-29 03:04 · 항목 51개'], ['a', '가져온 파일 a · 2027-01-02 13:45 · 항목 7개']]);
  const configs = [{ id: 'one', name: '하나', have: { 25: 1, 49: 1 } }, { id: 'two', name: '둘', have: { 25: 2, 49: 2 } }];
  const of = (from) => libraryConfigs({ configs, imports }, from).map(({ id, name, have }) => [id, name, have]);
  assert.deepEqual(of(null), [['one', '하나', { 25: 1, 49: 1 }], ['two', '둘', { 25: 2, 49: 2 }]]);
  assert.deepEqual(of('b'), [['one', '하나', { 25: 25, 49: 30 }], ['two', '둘', { 25: 0, 49: 0 }]]);
  assert.deepEqual(of('a'), [['one', '하나', { 25: 0, 49: 0 }], ['two', '둘', { 25: 3, 49: 7 }]]);
  assert.deepEqual(of('gone').map(([, , have]) => have), [{ 25: 0, 49: 0 }, { 25: 0, 49: 0 }]);
});

test('how far a set may be from all flops is said of that very set, in a report and side by side', () => {
  for (const [flops, usual, worst, value] of [[25, 3.2, 5.4, 0.28], [49, 1.4, 3.5, 0.23], [95, 0.7, 1.6, 0.18]]) {
    const one = { ...TOLD, report: { ...REPORT, set: `fs1-${flops}`, flops, errors: { all: { usual, worst }, groups: { usual: 9.1, worst: 9.2 }, value } } };
    for (const { lines } of [libraryReportView(one), libraryCompareView([one, { ...one, config: { ...CONFIG, depth: 40 } }])]) {
      for (const said of [`플랍 ${flops}개가 1,755개를 대신`, `보통 ${usual}%p, 클 때 ${worst}%p였고`, `BB의 값은 팟의 ${value}% 안에서`]) assert.ok(lines.join('\n').includes(said), `${flops}: ${said}`);
    }
  }
});

test('what is said of another configuration is its own: its tree, pot, sizes, accuracy, ranges and unit', () => {
  const config = { id: 'sb-bb-srp-40-standard-icm', name: 'SB 대 BB 싱글레이즈 40BB standard 토너먼트(ICM)', depth: 40, tree: 'standard', icm: true, positions: ['SB', 'BB'], aggressor: 0, pot: 6, stack: 37 };
  const first = { ...rate(0.5), sizes: [{ kind: 'bet', to: 2, rate: 0.25, reached: 0.125 }, { kind: 'allin', to: 37, rate: 0.75, reached: 0.375 }] };
  const told = { config, source: { ...TOLD.source, id: 'another-baseline', version: '4.1.0' }, report: { ...REPORT, all: sums({ first }), accuracy: { most: 0.0067, mean: 0.0019, unconverged: 3 } } };
  const view = libraryReportView(told);
  const ranges = '레인지: 기준표 another-baseline@4.1.0과 공개 행동으로 추정한 것입니다(보정되지 않음). 100BB 기준표 그대로라 얕은 스택의 실제 레인지와 다릅니다.';
  const tree = '벳 크기: 표준 · 벳 33/75%, 레이즈 2회. 스택이 얕으면 올인이 더해지거나 벳과 레이즈가 올인으로 바뀝니다. 실제로 고를 수 있던 벳의 크기는 표에 있습니다.';
  const own = '균형까지의 거리(두 사람의 이득을 저마다 시작 팟의 자기 상금 가치로 나눈 것의 평균)';
  for (const said of [`푼 정확도: ${own} 가장 큰 플랍 0.67%, 평균 0.19%. 덜 풀린 플랍이 3개 있습니다.`, ranges, `시작 팟 6BB, 남은 스택 37BB. ${tree}`]) assert.ok(view.lines.includes(said), said);
  assert.deepEqual(view.all.rows[0], ['SB 컨티뉴에이션 벳(첫 행동)', '50.0%', '100.0%', '벳 2BB(팟의 33%) 25% · 올인 37BB 75%']);
  const beside = libraryCompareView([told, { ...told, config: { ...config, depth: 20 } }]).lines;
  assert.deepEqual([beside.includes(ranges), beside.includes(tree)], [true, true]);
  assert.equal(libraryFlopEnd({ config, end: { gapShare: 0.0017, iterations: 60 } }), `${own} 0.17% · 반복 60번. 이 컴퓨터에서 푼 것으로 냈습니다.`);
  assert.deepEqual([{ how: 'one', action: 0, value: -0.43 }, { how: 'mixed', value: 1.07 }].map((worth) => libraryNodeView({ ...NODES[0], worth }, config).value), ['모두가 체크만 한다고 쳤을 때의 값 -0.43 상금 등가 BB', '이 자리의 값 1.07 상금 등가 BB']);
  const kings = { cls: 'KK', share: 0.03, value: 1.5, freq: [0.25, 0.75], ev: [1, 1.67] };
  assert.deepEqual(libraryClassView({ ...NODES[0], classes: [kings] }, 'KK', config), { head: 'KK — 이 자리에 온 레인지의 3.0% · 값 1.50 상금 등가 BB', rows: [['체크', '25.0%', '1.00 상금 등가 BB'], ['벳 2.75', '75.0%', '1.67 상금 등가 BB']] });
});

test('a value goes with what it was read of, and that is said of one that too few flops have too', () => {
  assert.equal(libraryValueText({ value: null, mixed: 0.31, one: 0.19, none: 0.5 }, CONFIG), '내지 않음 — 플랍 무게의 31.0%는 섞은 전략의 값, 19.0%는 모든 패가 한 행동만 한다고 친 값, 50.0%는 값 없음');
  assert.match(libraryValueText({ value: 1, mixed: 1, one: 0, none: 0 }, { ...CONFIG, icm: true }), /^1\.00 상금 등가 BB — 플랍 무게의 100\.0%는 섞은 전략의 값, 0\.0%/);
});

// (#640: a service now says what a value may be off by; one of before says what it was read of, as the tests above have it.)
const off = (value, bound = 0, missing = bound / 20, unread = 0) => ({ value, bound, missing, unread });

test('a value is said with what it may be off by beside it, and why one is not said', () => {
  const said = (v, config = CONFIG) => libraryValueText(v, config);
  assert.equal(said(off(9.55, 0)), '9.55BB');
  assert.equal(said(off(9.551, 0.0569, 0.0003)), '9.55BB — 어림, ±0.06BB(시작 팟의 1.1%)까지. 레인지가 거의 쓰지 않는 행동(0.03%)에는 값이 없습니다.');
  // What is shown of a bound is never less than it: rounded up, a whole number of the last place as it is.
  assert.match(said(off(1, 0.0001, 0.000001)), /±0\.01BB\(시작 팟의 0\.1%\)까지\. 레인지가 거의 쓰지 않는 행동\(0\.01%\)/);
  assert.match(said(off(1, 0.06, 0.0007)), /±0\.06BB\(시작 팟의 1\.1%\)까지\. 레인지가 거의 쓰지 않는 행동\(0\.07%\)/);
  assert.match(said(off(1, 0.11, 0.0029), { ...CONFIG, pot: 11 }), /±0\.11BB\(시작 팟의 1\.0%\)까지\. .*\(0\.29%\)/);
  assert.equal(said(off(2.5, 0.06, 0.0007, 0.0004)), '2.50BB — 어림, ±0.06BB(시작 팟의 1.1%)까지. 값을 읽을 수 없는 자리가 0.07% 있습니다.');
  assert.equal(said(off(null, 0.4, 0.02)), '내지 않음 — 레인지가 거의 쓰지 않는 행동(2.00%)에 값이 없어 ±0.40BB(시작 팟의 7.3%)까지 틀릴 수 있습니다. 3%를 넘으면 값을 내지 않습니다.');
  assert.equal(said(off(null, 10.125, 0.25, 0.25)), '내지 않음 — 값을 읽을 수 없는 자리가 25.00%여서 ±10.13BB(시작 팟의 184.1%)까지 틀릴 수 있습니다. 3%를 넘으면 값을 내지 않습니다.');
  assert.equal(said(off(3, 0.06, 0.0007), { ...CONFIG, icm: true }), '3.00 상금 등가 BB — 어림, ±0.06 상금 등가 BB(시작 팟의 1.1%)까지. 레인지가 거의 쓰지 않는 행동(0.07%)에는 값이 없습니다.');
});

test('a report, its flops, a decision and depths side by side carry the bound, and say once what it leaves out', () => {
  const exact = [off(2.26), off(3.24)];
  const near_ = [off(2.26, 0.0569, 0.0003), off(3.24)];
  const report = (all, ...rows) => ({ ...REPORT, all: sums({ ev: all }), rows: rows.map((ev) => ({ ...REPORT.rows[0], ...sums({ ev }) })) });
  const view = (of) => libraryReportView({ ...TOLD, report: of });
  const plain = view(report(exact, exact));
  assert.deepEqual([plain.values, plain.note, plain.flops.starred], [['BB의 값: 2.26BB', 'BTN의 값: 3.24BB'], null, false]);
  const told = view(report(near_, near_, [off(null, 0.5, 0.012), off(1.5, 0.001, 0.00002)]));
  assert.equal(told.values[0], 'BB의 값: 2.26BB — 어림, ±0.06BB(시작 팟의 1.1%)까지. 레인지가 거의 쓰지 않는 행동(0.03%)에는 값이 없습니다.');
  assert.equal(told.note, LIBRARY_ESTIMATE_KO);
  assert.deepEqual(told.flops.rows.map(({ cells }) => cells.slice(-3, -1)), [['2.26 ±0.06*', '3.24'], ['—', '1.50 ±0.01*']]);
  assert.deepEqual([told.flops.starred, told.flops.starNote], [true, LIBRARY_BOUND_STAR_KO]);
  // A flop that alone has an estimate is enough for the note.
  assert.equal(view(report(exact, exact, near_)).note, LIBRARY_ESTIMATE_KO);
  // One that is not said has no estimate to note.
  assert.equal(view(report([off(null, 5, 0.25, 0.25), off(3.24)], exact)).note, null);
  assert.equal(libraryReportView(TOLD).flops.starNote, LIBRARY_STAR_KO, 'of a service of before, what it always said');
  assert.equal(libraryReportView(TOLD).note, null);

  const beside = (a, b) => libraryCompareView([{ ...TOLD, report: report(a, a) }, { ...TOLD, config: { ...CONFIG, depth: 40, pot: 11 }, report: report(b, b) }]);
  const compared = beside([off(2.2349, 0.0569, 0.0003), off(null, 0.4, 0.02)], [off(5.5), off(null, 10, 0.25, 0.25)]);
  const values = compared.rows.filter(([name]) => name.includes('의 값'));
  assert.deepEqual(values, [['BB의 값(팟 대비)', '40.6% ±1.1%', '50%'], ['BTN의 값(팟 대비)', '내지 않음(±7.3%)', '내지 않음(±91.0%)']]);
  assert.match(compared.lines.join('\n'), /값이 없는 행동 때문에 시작 팟의 3%를 넘게 틀릴 수 있으면 내지 않습니다\./);
  assert.doesNotMatch(compared.lines.join('\n'), /90%/);
  assert.equal(compared.lines.filter((line) => line === LIBRARY_ESTIMATE_KO).length, 1);
  assert.equal(beside(exact, exact).lines.includes(LIBRARY_ESTIMATE_KO), false);
  // One depth with an estimate is enough.
  assert.equal(beside(exact, near_).lines.includes(LIBRARY_ESTIMATE_KO), true);

  const node = (worth) => libraryNodeView({ ...NODES[0], worth }, CONFIG);
  assert.deepEqual([node(off(3.25)).value, node(off(3.25)).note], ['이 자리의 값 3.25BB', undefined]);
  assert.deepEqual([node(off(3.25, 0.06, 0.0007)).value, node(off(3.25, 0.06, 0.0007)).note], ['이 자리의 값 3.25BB — 어림, ±0.06BB(시작 팟의 1.1%)까지. 레인지가 거의 쓰지 않는 행동(0.07%)에는 값이 없습니다.', LIBRARY_ESTIMATE_KO]);
  assert.deepEqual([node(off(null, 0.4, 0.02)).value, node(off(null, 0.4, 0.02)).note], ['이 자리의 값: 내지 않음 — 레인지가 거의 쓰지 않는 행동(2.00%)에 값이 없어 ±0.40BB(시작 팟의 7.3%)까지 틀릴 수 있습니다. 3%를 넘으면 값을 내지 않습니다.', undefined]);
  assert.equal(node(null).value, '이 자리에서는 값을 내지 않습니다.');
});

test('depths side by side, each value by its own pot', () => {
  const first = { ...rate(0.2), sizes: [{ kind: 'allin', to: 17.5, rate: 1, reached: 0.2 }] };
  const other = { ...TOLD, config: { ...CONFIG, depth: 40, pot: 11 }, report: { ...REPORT, accuracy: { most: 0.0039, mean: 0.0021, unconverged: 2 },
    all: sums({ first, checkRaise: null, ev: [{ value: null, mixed: 0.3, one: 0.4, none: 0.3 }, { value: 5.5, mixed: 0.1, one: 0.9, none: 0 }] }) } };
  const { title, lines, heads, rows } = libraryCompareView([TOLD, other]);
  assert.equal(title, '스택 깊이별 비교 · 플랍 25개');
  assert.deepEqual(heads, ['무엇', '20BB', '40BB']);
  // Of each depth its own: the sizes there were, what each value was read of whether it is said or not, and how well it was solved.
  assert.deepEqual(rows.map((row) => row.slice(1)), [['1.2%', '20.0%'], ['50% 100', '올인 100'], ['61.3%', '61.3%'], ['50% 80 · 올인 20', '25% 80 · 올인 20'], ['10.5%', '레이즈할 수 없음'],
    ['41%', '내지 않음'], ['95.0% · 5.0% · 0.0%', '30.0% · 40.0% · 30.0%'], ['59%', '50%'], ['90.0% · 2.0% · 8.0%', '10.0% · 90.0% · 0.0%'],
    ['5.5 · 17.5BB', '11 · 17.5BB'], ['0.41% · 0.28%', '0.39% · 0.21%'], ['1개', '2개']]);
  const named = ['BB 돈크 벳(첫 행동)', 'BTN 컨티뉴에이션 벳(체크를 받은 뒤)'].flatMap((name) => [name, `${name}의 크기(팟의 %와 고른 몫)`]);
  assert.deepEqual(rows.slice(0, 9).map(([name]) => name), [...named, 'BB 체크레이즈(체크하고 레이즈할 수 있는 벳을 받은 뒤)',
    ...['BB', 'BTN'].flatMap((who) => [`${who}의 값(팟 대비)`, `${who}의 값을 낸 플랍의 무게(섞은 전략의 값 · 모든 패가 한 행동만 한다고 친 값 · 값 없음)`])]);
  // What the numbers are of is said here, of these reports: the one below them may be of more flops.
  const text = lines.join('\n');
  for (const said of [/플랍 25개가 1,755개를 대신/, /보통 3\.2%p, 클 때 5\.4%p/, /작은 게임 둘\(BTN 대 BB 싱글레이즈 5BB, 3벳 20BB\)에서만/, /BB의 값은 팟의 0\.28% 안에서/, /체크레이즈와 크기의 차이, 깊이를 견준 차이가 얼마나 맞는지는 재지 않았습니다/, /90%보다 적으면 내지 않습니다/, /스택이 얕으면 올인이 더해지거나/, /저마다의 시작 팟에 대한 비율/, /local-preflop-baseline@3\.0\.0/, /보정되지 않음/, /100BB 기준표 그대로/, /벳 50%/,
    /푼 정확도는 착취 가능성\(시작 팟 대비\)/]) assert.match(text, said);
  assert.doesNotMatch(text, /상금|질감별/);
  const exact = { ...REPORT, set: 'fs1-49', flops: 49, errors: { all: { usual: 1.4, worst: 3.5 }, groups: { usual: 1.8, worst: 6.3 }, value: 0.23 }, accuracy: { most: 0.003, mean: 0.0021, unconverged: 0 } };
  const prizes = libraryCompareView([20, 40].map((depth) => ({ ...TOLD, config: { ...CONFIG, depth, icm: true }, report: exact })));
  assert.deepEqual([prizes.title, prizes.rows.length], ['스택 깊이별 비교 · 플랍 49개', 11]);
  for (const said of [/보통 1\.4%p, 클 때 3\.5%p/, /상금 등가 BB를 저마다의 시작 팟\(칩, BB\)으로 나눈 것/, /한 가지 경우만/, /푼 정확도는 균형까지의 거리/]) assert.match(prizes.lines.join('\n'), said);
  // The flops that were not solved well are counted as soon as one depth has some.
  const mixed = libraryCompareView([{ ...TOLD, config: { ...CONFIG, depth: 100 }, report: exact }, { ...TOLD, config: { ...CONFIG, depth: 100 } }]);
  assert.deepEqual([mixed.rows.at(-1), /얕은 스택/.test(mixed.lines.join())], [['덜 풀린 플랍', '0개', '1개'], false]);
  assert.deepEqual(libraryCompareView([TOLD, { ...TOLD, report: exact }]).rows.at(-1), ['덜 풀린 플랍', '1개', '0개']);
  // One shallow stack among them is enough for what is said of the ranges; and where no bet was made there are no sizes to tell.
  const none = libraryCompareView([40, 100].map((depth) => ({ ...TOLD, config: { ...CONFIG, depth }, report: { ...REPORT, all: sums({ first: { ...rate(0), sizes: [] } }) } })));
  assert.match(none.lines.join(), /얕은 스택/);
  assert.deepEqual(none.rows[1].slice(1), ['—', '—']);
});

test('one flop: where a decision is, what the whole range does there, and one class of it', () => {
  assert.deepEqual([0, 1, 2].map((at) => libraryPlace(NODES, at, CONFIG)), ['BB의 차례', 'BB 체크 → BTN의 차례', 'BB 체크 → BTN 벳 2.75 → BB의 차례']);
  assert.deepEqual(libraryNodeView(NODES[0], CONFIG), { reached: '이 자리에 이르는 몫 100.0%', mix: [{ label: '체크', share: '99.5%' }, { label: '벳 2.75', share: '0.5%' }], value: '모두가 체크만 한다고 쳤을 때의 값 2.10BB' });
  assert.equal(libraryNodeView({ ...NODES[0], worth: { ...NODES[0].worth, action: 1 } }, CONFIG).value, '모두가 벳 2.75만 한다고 쳤을 때의 값 2.10BB');
  assert.equal(libraryNodeView(NODES[1], CONFIG).value, '이 자리의 값 3.25BB');
  assert.equal(libraryNodeView({ ...NODES[1], worth: null }, CONFIG).value, '이 자리에서는 값을 내지 않습니다.');
  assert.deepEqual(libraryNodeView(NODES[2], CONFIG), { reached: '이 자리에 이르는 몫 0.0% — 거의 이르지 않아 전략을 싣지 않았습니다.', mix: [], value: '' });
  assert.deepEqual(libraryClassView(NODES[0], 'AA', CONFIG), { head: 'AA — 이 자리에 온 레인지의 2.0% · 패 전체의 값 없음', rows: [['체크', '100.0%', '4.50BB'], ['벳 2.75', '0.0%', '값 없음']] });
  assert.equal(libraryClassView(NODES[0], 'KK', CONFIG), null);
  const kings = { cls: 'KK', share: 0.03, value: 1.5, freq: [0.25, 0.75], ev: [1, 1.67] };
  assert.deepEqual(libraryClassView({ ...NODES[0], classes: [...NODES[0].classes, kings] }, 'KK', CONFIG),
    { head: 'KK — 이 자리에 온 레인지의 3.0% · 값 1.50BB', rows: [['체크', '25.0%', '1.00BB'], ['벳 2.75', '75.0%', '1.67BB']] });
});

test('the numbers and names that are said are those that were given, whichever they are', () => {
  const left = (hours, waiting) => /남은 시간 약 (.*)\(/.exec(libraryRunView({ bundle: 'base', state: waiting ? 'waiting' : 'running', code: null, waiting, done: 3, total: 735, skipped: [], failed: 0, leftMs: hours * 3600_000, basis: 'reference' }).line)[1];
  assert.deepEqual([left(4.3, null), left(0.4, null), left(4.3, 'game')], ['4.3시간', '24분', '4.3시간']);
  assert.deepEqual([['둘', { 25: 3, 49: 3, 95: 3 }], ['셋', { 25: 25, 49: 49, 95: 60 }]].map(([name, have]) => libraryConfigLabel({ name, have })), ['둘 · 아직 없음(25개 가운데 3개)', '셋 · 플랍 49개']);
  const depths = [40, 100, 10, 20].map((depth) => ({ id: `sb-bb-srp-${depth}-light`, depth, have: { 25: 25 } }));
  assert.deepEqual(libraryDepths(depths, depths[0].id).map(({ depth }) => depth), [10, 20, 40, 100]);
  const small = { ...CONFIG, name: 'SB 대 BB 싱글레이즈 40BB light', positions: ['SB', 'BB'], aggressor: 0, depth: 40, pot: 5, stack: 37.5 };
  assert.equal(libraryMeasures(small)[2].name, 'SB 체크레이즈(체크하고 레이즈할 수 있는 벳을 받은 뒤)');
  const report = { ...REPORT, set: 'fs1-49', flops: 49, errors: { all: { usual: 1.4, worst: 3.5 }, groups: { usual: 1.8, worst: 6.3 }, value: 0.23 } };
  const { title, lines } = libraryReportView({ ...TOLD, config: small, report });
  assert.equal(title, 'SB 대 BB 싱글레이즈 40BB light · 플랍 49개');
  assert.ok(lines.some((line) => line.includes('질감별 베팅 빈도의 차이는 이 묶음으로 보통 1.8%p, 클 때 6.3%p였습니다.')), lines.join());
  assert.deepEqual(libraryCompareView([TOLD, { ...TOLD, config: small }]).rows.find(([name]) => name === '시작 팟 · 남은 스택'), ['시작 팟 · 남은 스택', '5.5 · 17.5BB', '5 · 37.5BB']);
  assert.deepEqual([libraryNodeView({ ...NODES[1], reach: 0.254 }, CONFIG).reached, libraryNodeView({ ...NODES[2], reach: 0.0009 }, CONFIG).reached], ['이 자리에 이르는 몫 25.4%', '이 자리에 이르는 몫 0.1% — 거의 이르지 않아 전략을 싣지 않았습니다.']);
  const classes = [1.5, 2.75].map((value, i) => ({ cls: ['KK', 'QQ'][i], share: 0.03, value, freq: [0.25, 0.75], ev: [1, 1.67] }));
  assert.deepEqual(classes.map(({ cls }) => libraryClassView({ ...NODES[0], classes }, cls, CONFIG).head), ['KK — 이 자리에 온 레인지의 3.0% · 값 1.50BB', 'QQ — 이 자리에 온 레인지의 3.0% · 값 2.75BB']);
  assert.match(libraryError('LIBRARY_SET_MISSING', { missing: 12 }), / 12개가 더 필요/);
});

test('a refusal in words: the library\'s own, how many flops are missing, and any other as the lab says it', () => {
  assert.match(libraryError('LIBRARY_SET_MISSING', { missing: 7 }), /25개가 다 풀리지 않아.* 7개가 더 필요/);
  assert.doesNotMatch(libraryError('LIBRARY_SET_MISSING'), /undefined|더 필요/);
  const codes = ['LIBRARY_BUSY', 'LIBRARY_CODE_CHANGED', 'LIBRARY_ITEM_MISSING', 'LIBRARY_SET_MISSING', 'GRID_LOCKED', 'no such code'];
  assert.equal(new Set(codes.map((code) => libraryError(code))).size, codes.length);
});
