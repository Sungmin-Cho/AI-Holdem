// The flops, the configurations and the bundles of the precomputed library (#577): the 1,755 flops, the committed sets (the
// rule picks them again), and what each bundle solves in which order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { labChart } from '../tools/drill-cli.js';
import { createLibraryStore, fileBytes } from '../tools/library-store.js';
import { flopSetsSource, planLines, statusLines } from '../tools/solver-library.js';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { hashCanonical } from '../shared/decision-observation.js';
import { flopShape } from '../training/solver/flop-limits.js';
import { presetSpot } from '../training/solver/presets.js';
import { allFlops, flopOf } from '../training/solver/library/flops.js';
import { FLOP_SETS } from '../training/solver/library/flop-sets.js';
import { BUNDLES, CONFIGS, bundleItems, bundleOf, bundleReference, configOf, configSpot } from '../training/solver/library/grid.js';
import { itemHash, itemSpec } from '../training/solver/library/item.js';
import { madeUpItem } from './helpers/library-item.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const DECK = [...'23456789TJQKA'].flatMap((rank) => [...'cdhs'].map((suit) => rank + suit));

test('every flop there is falls on one of 1,755, as many of them as it counts, whatever their order', () => {
  const counted = new Map();
  for (let a = 0; a < 52; a += 1) for (let b = a + 1; b < 52; b += 1) for (let c = b + 1; c < 52; c += 1) {
    const flop = flopOf([DECK[b], DECK[c], DECK[a]]);
    counted.set(flop.id, (counted.get(flop.id) ?? 0) + 1);
  }
  const all = allFlops();
  assert.equal(all.length, 1755);
  assert.deepEqual(new Map(all.map(({ id, count }) => [id, count])), new Map([...counted].sort(([x], [y]) => (x < y ? -1 : 1))));
  assert.deepEqual(all.map(({ id }) => id), [...counted.keys()].sort(), 'in the order of their ids');
  assert.equal(all.reduce((sum, { count }) => sum + count, 0), 22_100);
  for (const { id, cards } of all) assert.deepEqual(flopOf(cards), { id, cards: id.match(/../g), count: counted.get(id) }, 'the normal form of a normal form is itself');
});

test('a flop is told from its cards alone, and what is no flop is refused', () => {
  assert.equal(flopOf(['4s', 'Kd', '9h']).id, flopOf(['9c', '4h', 'Ks']).id, 'three suits, whichever');
  assert.notEqual(flopOf(['Ks', '9s', '4d']).id, flopOf(['Ks', '9d', '4s']).id, 'which two cards share a suit matters');
  assert.deepEqual(flopOf(['2h', 'As', 'Ks']), { id: 'AcKc2d', cards: ['Ac', 'Kc', '2d'], count: 12 });
  for (const bad of [null, [], ['As', 'Kd'], ['As', 'Kd', 'As'], ['As', 'Kd', 'Xx'], ['As', 'Kd', '2c', '3c'], 'AsKd2c']) assert.throws(() => flopOf(bad), TypeError);
});

test('the committed sets are what the rule picks, to the byte', () => {
  assert.equal(fs.readFileSync(new URL('../training/solver/library/flop-sets.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n'), flopSetsSource());
});

test('a set is the beginning of the next, its weights are whole millionths of all flops', () => {
  assert.deepEqual(Object.keys(FLOP_SETS), ['fs1-25', 'fs1-49', 'fs1-95']);
  const names = Object.values(FLOP_SETS).map((set) => set.map(([flop]) => flop));
  assert.deepEqual(names.map((list) => list.length), [25, 49, 95]);
  assert.deepEqual(names[1].slice(0, 25), names[0]);
  assert.deepEqual(names[2].slice(0, 49), names[1]);
  const normal = new Set(allFlops().map(({ id }) => id));
  for (const set of Object.values(FLOP_SETS)) {
    assert.equal(new Set(set.map(([flop]) => flop)).size, set.length);
    assert.equal(set.reduce((sum, [, weight]) => sum + weight, 0), 1_000_000);
    for (const [flop, weight] of set) { assert.ok(normal.has(flop), flop); assert.ok(Number.isInteger(weight) && weight > 0, `${flop} ${weight}`); }
  }
});

test('the bundles: what each holds, and how long and how large it was on the reference machine', () => {
  assert.deepEqual(BUNDLES.map(({ id }) => id), ['base', 'icm-20', 'icm-40', 'standard-20', 'base-95']);
  assert.equal(new Set(CONFIGS.map(({ id }) => id)).size, CONFIGS.length);
  assert.deepEqual(new Set(BUNDLES.flatMap(({ configs }) => configs)), new Set(CONFIGS.map(({ id }) => id)), 'every configuration is in a bundle');
  assert.equal(bundleOf('base').configs.length, 15);
  assert.ok(bundleOf('base').configs.every((id) => configOf(id).icm === null && configOf(id).tree === 'light'));
  assert.deepEqual(configOf('btn-bb-srp-40-light-icm').icm, { stacks: [40, 40, 40, 40, 40, 40], payouts: [5000, 3000, 2000] });
  // What a user reads.
  assert.deepEqual(BUNDLES.map(({ name }) => name), ['기본', '토너먼트(ICM) 20BB', '토너먼트(ICM) 40BB', '큰 트리(standard) 20BB', '기본을 플랍 95개로 늘리기']);
  const situations = { 'btn-bb-srp': 'BTN 대 BB 싱글레이즈', 'sb-bb-srp': 'SB 대 BB 싱글레이즈', 'btn-bb-3bp': 'BTN 대 BB 3벳', 'co-btn-3bp': 'CO 대 BTN 3벳' };
  for (const { id, name } of CONFIGS) {
    const [, situation, depth, tree, prizes] = /^(\w+-\w+-\w+)-(\d+)-(\w+?)(-icm)?$/.exec(id);
    assert.equal(name, `${situations[situation]} ${depth}BB ${tree}${prizes ? ' 토너먼트(ICM)' : ''}`);
  }
  assert.deepEqual(Object.keys(CONFIGS[0]).sort(), ['defender', 'depth', 'icm', 'id', 'name', 'opener', 'potType', 'reference', 'seated', 'tree']);
  // What was measured on the reference machine: seconds and GiB of one flop.
  assert.deepEqual(CONFIGS.map(({ id, reference: { seconds, gib } }) => `${id} ${seconds} ${gib}`), [
    'btn-bb-srp-10-light 6.7 0.9', 'btn-bb-srp-20-light 36.3 2', 'btn-bb-srp-40-light 62.7 3.6', 'btn-bb-srp-100-light 68 4.7',
    'sb-bb-srp-20-light 37.1 1.9', 'sb-bb-srp-40-light 53.8 3.4', 'sb-bb-srp-100-light 72.2 4.5', 'btn-bb-3bp-20-light 1.1 0.4',
    'btn-bb-3bp-40-light 5.9 0.7', 'btn-bb-3bp-60-light 22.3 1.5', 'btn-bb-3bp-100-light 49.1 2.5', 'co-btn-3bp-20-light 0.7 0.3',
    'co-btn-3bp-40-light 3.5 0.5', 'co-btn-3bp-60-light 14.3 0.8', 'co-btn-3bp-100-light 23.3 1', 'btn-bb-srp-20-light-icm 124.1 2',
    'btn-bb-srp-40-light-icm 283 3.6', 'btn-bb-srp-20-standard 130.1 5.6', 'sb-bb-srp-20-standard 126.5 5.8',
  ]);
  const told = Object.fromEntries(BUNDLES.map((bundle) => { const { items, hours, gib } = bundleReference(bundle); return [bundle.id, [items, ...hours.map((x) => Math.round(x * 10) / 10), gib]]; }));
  assert.deepEqual(told, { base: [735, 5.6, 7.2, 4.7], 'icm-20': [49, 1.5, 1.9, 2], 'icm-40': [49, 3.5, 4.4, 3.6], 'standard-20': [98, 3.1, 4, 5.8], 'base-95': [690, 5.3, 6.7, 4.7] });
  assert.deepEqual(bundleReference(bundleOf('icm-20')).hours, [0.9, 1.15].map((share) => share * 124.1 * 49 / 3600));
  assert.ok([BUNDLES, BUNDLES[0], BUNDLES[0].configs, CONFIGS, CONFIGS[0], CONFIGS[0].reference, configOf('btn-bb-srp-40-light-icm').icm.stacks].every(Object.isFrozen), 'they are everybody\'s');
  assert.equal(bundleOf('nothing'), null);
  assert.equal(configOf('nothing'), null);
});

test('a bundle solves the first 25 flops of every configuration before the rest of any, and names no item twice', () => {
  for (const bundle of BUNDLES) {
    const items = bundleItems(bundle, labChart);
    const expected = [];
    let from = 0;
    for (const set of bundle.sets) { for (const config of bundle.configs) for (const [flop] of FLOP_SETS[set].slice(from)) expected.push(`${set} ${config} ${flop}`); from = FLOP_SETS[set].length; }
    assert.deepEqual(items.map(({ set, config, flop }) => `${set} ${config} ${flop}`), expected);
    assert.equal(new Set(items.map(({ hash }) => hash)).size, items.length);
    for (const { work, config } of items) assert.equal(work, configOf(config).reference.seconds);
    // Each carries the spot its address was made from.
    for (const { hash, spec } of items) assert.equal(itemHash(spec), hash);
    for (const { spec, config, flop } of [items[0], items.at(-1)]) assert.deepEqual(spec, itemSpec(configSpot(configOf(config), flop, labChart)));
  }
  const base = bundleItems(bundleOf('base'), labChart).map(({ hash }) => hash);
  assert.equal(base.length, 735);
  assert.deepEqual(bundleItems(bundleOf('base-95'), labChart).slice(0, 735).map(({ hash }) => hash), base, 'the larger one goes on from the base');
  // Every address there is, in this order. A change here means that what was solved so far is not found any more (item.js SOLVE).
  const all = new Set(BUNDLES.flatMap((bundle) => bundleItems(bundle, labChart).map(({ hash }) => hash)));
  assert.deepEqual([all.size, hashCanonical([...all])], [1621, '15e1d64192ec119d854a5376d61dffcc3a156a3615d78bce61685cb01ec299d8']);
});

test('a configuration is the lab\'s own preset spot on that flop, one the lab would make', () => {
  assert.equal(CONFIGS.length, 19);
  for (const config of CONFIGS) {
    const { seated, potType, opener, defender, depth, tree, icm } = config;
    const { spec, spotKeys, source } = configSpot(config, 'Tc8d3c', labChart);
    const preset = presetSpot({ seated, potType, opener, defender, street: 'flop', board: ['Tc', '8d', '3c'], tree, depth, ...(icm ? { icm: structuredClone(icm) } : {}) }, labChart);
    assert.deepEqual(spec, preset.spec);
    assert.deepEqual(source, { kind: 'chart', ...labChart(preset.spotKeys[0]).source, spotKeys: preset.spotKeys });
    assert.deepEqual(spotKeys, preset.spotKeys);
    // The first of its charts, the one of whoever raised.
    assert.equal(configSpot(config, 'Tc8d3c', (key) => ({ ...labChart(key), source: { id: key } })).source.id, spotKeys[0]);
    assert.equal(flopShape({ pot: spec.pot, stack: spec.stack, tree: spec.tree, depth }).taken, true, config.id);
  }
});

test('plan says what each bundle comes to and which configurations may not fit, from committed numbers', async () => {
  const lines = await planLines({ total: 8 * 1024 ** 3 });
  assert.equal(lines[0], '이 컴퓨터에서 풀이 하나가 쓸 수 있는 메모리: 3.2GiB');
  assert.ok(lines.includes('기본 (base): 735개, 5.6~7.2시간, 최대 4.7GiB'));
  assert.ok(lines.includes('기본을 플랍 95개로 늘리기 (base-95): 690개, 5.3~6.7시간, 최대 4.7GiB (기본에 더하는 것만)'));
  const base = lines.slice(lines.findIndex((line) => line.startsWith('기본 (base)')) + 1);
  assert.deepEqual(base.slice(0, base.findIndex((line) => !line.startsWith('  '))), ['BTN 대 BB 싱글레이즈 40BB light (참고 3.6GiB)', 'BTN 대 BB 싱글레이즈 100BB light (참고 4.7GiB)',
    'SB 대 BB 싱글레이즈 40BB light (참고 3.4GiB)', 'SB 대 BB 싱글레이즈 100BB light (참고 4.5GiB)'].map((text) => `  메모리가 모자랄 수 있음: ${text}`));
  assert.equal((await planLines({ total: 64 * 1024 ** 3 })).some((line) => line.includes('모자랄')), false);
});

test('status says where the library is, what it takes, and what of each bundle is there and whole', async () => {
  const dir = path.join(createOwnedTempDir('library-status'), 'library');
  assert.deepEqual((await statusLines({ dir })).slice(0, 4), [`폴더: ${dir}`, '쓴 용량: 0.0MB, 푼 항목 0개, 가져온 파일 0개 (한도 20GB)', '', '기본 (base): 735개 가운데 0개']);
  assert.equal(fs.existsSync(dir), false, 'looking makes no folder');
  const store = createLibraryStore({ dir });
  const items = [...bundleItems(bundleOf('base'), labChart).slice(0, 3), bundleItems(bundleOf('icm-20'), labChart)[0]];
  for (const item of items) assert.ok(store.write(item.hash, madeUpItem(item)));
  const bytes = items.reduce((sum, item) => sum + fileBytes(store.read(item.hash)), 0);
  assert.deepEqual(store.used(), { items: 4, imports: 0, bytes });
  // One of them is damaged: it takes its place on the disk and is not there.
  const file = path.join(dir, 'v1', 'items', items[1].hash.slice(0, 2), `${items[1].hash}.bin`);
  fs.writeFileSync(file, Buffer.alloc(3_000_000));
  const lines = await statusLines({ dir });
  assert.equal(lines[1], `쓴 용량: ${((bytes - fileBytes(madeUpItem(items[1])) + 3e6) / 1e6).toFixed(1)}MB, 푼 항목 4개, 가져온 파일 0개 (한도 20GB)`);
  assert.deepEqual(lines.slice(3), BUNDLES.map(({ id, name }) => `${name} (${id}): ${bundleItems(bundleOf(id), labChart).length}개 가운데 ${{ base: 2, 'icm-20': 1, 'base-95': 2 }[id] ?? 0}개`));
});

test('the command line: plan and flop-sets print, anything else says how it is used', () => {
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../tools/solver-library.js', import.meta.url)), ...args], childSpawnOptions({ encoding: 'utf8', timeout: 60_000 }));
  const plan = run('plan');
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /^기본 \(base\): 735개/m);
  const sets = run('flop-sets');
  assert.equal(sets.status, 0, sets.stderr);
  assert.equal(sets.stdout, flopSetsSource());
  for (const args of [[], ['nothing'], ['plan', 'more'], ['status', 'more'], ['toString'], ['verify', 'a', 'b'], ['import'], ['import', 'a', 'b'], ['export', 'all', 'a'], ['export', 'all', 'a', 'b', 'c']]) {
    const refused = run(...args);
    assert.equal(refused.status, 2);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /^usage: /);
  }
});
