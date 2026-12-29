// One item of the precomputed library (#577): what its address is made of, what its content says, and what is refused when it is
// read. (Contents no solver made, held to what one says: test/helpers/library-item.mjs. Real ones: library-child.test.js.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, hashCanonical } from '../shared/decision-observation.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { labChart } from '../tools/drill-cli.js';
import { lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { CONFIGS, bundleItems, bundleOf, configOf, configSpot } from '../training/solver/library/grid.js';
import { LIBRARY_LIMITS, SOLVE, decodeItem, encodeItem, flopLines, gapUnits, itemHash, itemSpec, makeItem } from '../training/solver/library/item.js';
import { madeUpAnswers, madeUpItem, presetItem } from './helpers/library-item.mjs';

const ITEM = presetItem();
const LIGHT = presetItem({ tree: 'light', depth: 20 });
const bytesOf = (content) => new TextEncoder().encode(canonicalJson(content));
const INVALID = { code: 'LIBRARY_ITEM_INVALID' };
/** A content changed by `change`, at the address its own spec has. */
const changed = (item, change) => { const content = structuredClone(madeUpItem(item)); change(content); return content; };
const refusedOf = (item, change, message) => { const content = changed(item, change); assert.throws(() => decodeItem(bytesOf(content), itemHash(content.spec)), INVALID, message); };

test('the address of an item changes with everything that changes what is solved, and with where its ranges come from', () => {
  const { spec, source } = configSpot(configOf('btn-bb-srp-20-light-icm'), 'Tc8d3c', labChart);
  const base = itemHash(itemSpec({ spec, source }));
  const { utility } = spec;
  const stacksBy = (change) => ({ utility: { ...utility, stacks: utility.stacks.map((stack, seat) => stack - change(utility.seats.includes(seat))) } });
  const others = [
    { spec: { ...spec, board: ['Tc', '8d', '3d'] } }, { spec: { ...spec, pot: spec.pot + 0.5 } }, { spec: { ...spec, stack: spec.stack - 1, ...stacksBy((inHand) => (inHand ? 1 : 0)) } },
    { spec: { ...spec, ...stacksBy((inHand) => (inHand ? 0 : 1)) } }, { spec: { ...spec, utility: { ...utility, payouts: [6000, 3000, 1000] } } },
    { spec: { ...spec, tree: { ...spec.tree, bet: [0.33] } } }, { spec: { ...spec, ranges: [{ ...spec.ranges[0], AA: 0.5 }, spec.ranges[1]] } },
    { spec: { ...spec, ranges: [spec.ranges[0], { ...spec.ranges[1], KK: 0.25 }] } }, { spec: { ...spec, ranges: [spec.ranges[1], spec.ranges[0]] } },
    { spec: Object.fromEntries(Object.entries(spec).filter(([key]) => key !== 'utility')) },
    { source: { ...source, id: 'other' } }, { source: { ...source, version: '3.0.1' } }, { source: { ...source, contentSha256: 'a'.repeat(64) } }, { source: { ...source, spotKeys: ['one'] } },
  ].map((change) => itemHash(itemSpec({ spec, source, ...change })));
  assert.equal(new Set([base, ...others]).size, others.length + 1);
  // How it is solved is part of the address too: the same spot under other rules is another item.
  const written = itemSpec({ spec, source });
  assert.deepEqual(written.solve, { rules: 1, goal: 0.003, every: 20, maxIterations: 1000 });
  assert.deepEqual(Object.keys(written).sort(), ['kind', 'schema', 'solve', 'source', 'spot']);
  assert.equal(base, hashCanonical(written));
  for (const key of Object.keys(SOLVE)) assert.notEqual(itemHash({ ...written, solve: { ...written.solve, [key]: written.solve[key] + 1 } }), base);
  assert.notEqual(itemHash({ ...written, schema: 2 }), base);
});

test('the addresses of the library do not move by themselves', () => {
  // A change here means every library made so far is solved again: it is the chart, the tree, or the form of an identity.
  const first = (id) => bundleItems(bundleOf(id), labChart)[0].hash;
  assert.deepEqual({ base: first('base'), icm: first('icm-20') }, { base: '4d42ad875118f78b11c1821a6f7d5573e710bbf08408cf3b35f41c19c311ec85', icm: '38baafdc82cb092967cb4d09c1f8670c514879b30c3731b241d81515d99d0bb1' });
});

test('an item is a flop of two players whose ranges a chart gives', () => {
  const { spec, source } = configSpot(configOf('btn-bb-srp-10-light'), 'Tc8d3c', labChart);
  assert.throws(() => itemSpec({ spec: { ...spec, board: [...spec.board, '2s'], street: 'turn' }, source }), { code: 'LIBRARY_SPEC_INVALID' });
  assert.throws(() => itemSpec({ spec: { ...spec, kind: 'threeway' }, source }));
  assert.throws(() => itemSpec({ spec: { ...spec, ranges: [...spec.ranges, spec.ranges[0]] }, source }));
  for (const bad of [null, {}, { ...source, kind: 'preflop' }, { ...source, more: 1 }, { ...source, contentSha256: 'ABC' }, { ...source, spotKeys: [] }, { ...source, spotKeys: ['a', 'b', 'c', 'd'] },
    { ...source, spotKeys: [''] }, { ...source, spotKeys: ['a', 7] }, { ...source, id: 'x'.repeat(201) }, { ...source, id: '' }, { ...source, version: 3 }, { ...source, id: ['a'] }, { ...source, version: { length: 1 } },
    { ...source, contentSha256: ['a'.repeat(64)] }, { ...source, spotKeys: 'a' }, { ...source, spotKeys: null }, { ...source, spotKeys: [['a']] }]) assert.throws(() => itemSpec({ spec, source: bad }), { code: 'LIBRARY_SPEC_INVALID' }, JSON.stringify(bad));
  for (const good of [{ ...source, id: 'x'.repeat(200), version: '3' }, { ...source, spotKeys: ['a', 'b', 'c'] }, { ...source, spotKeys: ['0'] }]) assert.deepEqual(itemSpec({ spec, source: good }).source, good);
});

test('the decisions of a flop: each below the action that leads to it, in the order of the actions', () => {
  const lines = flopLines(LIGHT.spec.spot);
  assert.deepEqual(lines[0], { path: [], player: 0, pot: 5.5, toCall: 0, commit: [0, 0], base: 0, actions: lines[0].actions, from: -1, by: -1 });
  lines.forEach((line, at) => {
    if (at === 0) return;
    const above = lines[line.from];
    assert.ok(line.from < at);
    assert.deepEqual(line.path, [...above.path, line.by]);
    assert.ok(line.by < above.actions.length);
    assert.equal(line.player, 1 - above.player);
    assert.equal(line.pot, Math.round((5.5 + line.commit[0] + line.commit[1]) * 1e4) / 1e4);
    assert.ok(at === 1 || lines[at - 1].path.join() < line.path.join() || line.path.length > lines[at - 1].path.length, 'depth first');
  });
  assert.equal(new Set(lines.map(({ path }) => path.join())).size, lines.length);
});

test('the decisions of every configuration are those of the tree the kernel solves and answers from', () => {
  for (const config of CONFIGS) {
    const { spot } = itemSpec(configSpot(config, 'Tc8d3c', labChart));
    const met = [];
    const walk = (node, path) => {
      if (node.type !== 'decision') return;
      const { player, pot, toCall, commit, base, actions, children } = node;
      met.push({ path, player, pot, toCall, commit, base, actions });
      children.forEach((child, action) => walk(child, [...path, action]));
    };
    walk(lazyTree(prepareKernelSpot(spot, { maxBytes: Infinity })).root, []);
    assert.deepEqual(flopLines(spot).map(({ from, by, ...line }) => line), met, config.id);
  }
});

test('a content is read back as it was written, in whole numbers, without a -0', () => {
  for (const item of [ITEM, LIGHT, presetItem({ icm: { stacks: Array(6).fill(5), payouts: [5000, 3000, 2000] } })]) {
    const answers = madeUpAnswers(item);
    answers[0].node.classes[0].ev[0] = -0.0001;
    answers[0].extra.classes[0].value = -0;
    answers[0].node.classes[1].ev[1] = null;
    answers[0].extra.classes[1].value = null;
    const content = makeItem(item.spec, { iterations: 120, gapShare: 0.0028 }, answers);
    assert.deepEqual(content.end, { iterations: 120, gapShare: 2800 });
    assert.ok(Object.is(content.nodes[0][2][0][4][0], 0) && Object.is(content.nodes[0][2][0][2], 0));
    assert.equal(content.nodes[0][2][1][4][1], null);
    assert.equal(content.nodes[0][2][1][2], null);
    const [reach, overall, classes] = content.nodes[1];
    assert.deepEqual([reach, overall], [Math.round(answers[1].node.lineShare * 1e6), answers[1].node.overall.map((x) => Math.round(x * 1e4))]);
    // (AA is the first of the 169 classes, AKs the second, 72o near the end.)
    assert.deepEqual(classes.map(([cls]) => cls), [0, 1, classes[2][0]]);
    assert.deepEqual(classes[0].slice(1, 3), [333_333, Math.round(answers[1].extra.classes[0].value * 1e3)]);
    assert.deepEqual(classes[0][4], answers[1].node.classes[0].ev.map((x) => Math.round(x * 1e3)));
    assert.deepEqual(classes.map((row) => row[3]), answers[1].node.classes.map(({ freq }) => freq.map((x) => Math.round(x * 1e4))));
    const bytes = encodeItem(content);
    assert.deepEqual(decodeItem(bytes, item.hash), content);
    assert.deepEqual(Buffer.from(encodeItem(decodeItem(bytes, item.hash))), Buffer.from(bytes));
  }
});

test('the gap is never said smaller than it was, and is at the goal exactly when it was', () => {
  for (const [share, units] of [[0, 0], [0.003, 3000], [0.005, 5000], [0.0050004, 5001], [0.0029999, 3000], [0.0030000001, 3001], [0.00233, 2330], [0.000001, 1], [1e-9, 1], [1e6, 1e12]]) assert.equal(gapUnits(share), units, String(share));
  // The numbers next to a whole number of millionths, where a product of doubles falls on the wrong side of it (446 times below, 358 above).
  const double = new Float64Array(1);
  const bits = new BigInt64Array(double.buffer);
  const beside = (share, by) => { double[0] = share; bits[0] += by; return double[0]; };
  for (let whole = 1; whole < 20_000; whole += 1) {
    assert.deepEqual([beside(whole / 1e6, -1n), whole / 1e6, beside(whole / 1e6, 1n)].map(gapUnits), [whole, whole, whole + 1]);
  }
  let state = 7;
  for (let k = 0; k < 20_000; k += 1) {
    state = (state * 48271) % 2147483647;
    const share = state / 2147483647 / 100;
    const units = gapUnits(share);
    assert.ok(units / 1e6 >= share && (units - 1) / 1e6 < share);
    assert.equal(units <= 3000, share <= 0.003);
  }
  for (const bad of [-1e-9, NaN, Infinity, 1e300, null, undefined, '0.1']) assert.throws(() => gapUnits(bad), { code: 'LIBRARY_ANSWER_INVALID' }, String(bad));
});

test('an answer that is not of the decision it was asked about is refused', () => {
  const lines = flopLines(LIGHT.spec.spot);
  const end = { iterations: 120, gapShare: 0.002 };
  const refused = (change, item = LIGHT, options = {}) => { const answers = structuredClone(madeUpAnswers(item, options)); change(answers); assert.throws(() => makeItem(item.spec, end, answers), { code: 'LIBRARY_ANSWER_INVALID' }, String(change)); };
  for (const none of [null, undefined, {}, []]) assert.throws(() => makeItem(LIGHT.spec, end, none), { code: 'LIBRARY_ANSWER_INVALID' });
  refused((a) => { a.pop(); });
  refused((a) => { a.push(a[0]); });
  refused((a) => { a[1] = null; });
  refused((a) => { [a[1], a[2]] = [a[2], a[1]]; });
  refused((a) => { a[1].node.board = ['Kc', '9d', '4s']; });
  refused((a) => { a[1].node.street = 'turn'; });
  refused((a) => { a[1].node.kind = 'terminal'; });
  refused((a) => { a[1].node.kind = 'chance'; });
  refused((a) => { a[1].node.player = 1 - a[1].node.player; });
  refused((a) => { a[1].node.pot += 0.5; });
  refused((a) => { a[1].node.toCall += 0.5; });
  refused((a) => { a[1].node.base = 1; });
  refused((a) => { a[1].node.commit = [...a[1].node.commit].map((x) => x + 0.5); });
  refused((a) => { a[1].node.actions.reverse(); });
  refused((a) => { a[1].node.actions[1].to += 0.5; });
  refused((a) => { a[1].node.actions.pop(); });
  refused((a) => { a[1].node.lineShare /= 2; });
  refused((a) => { a[1].extra = undefined; });
  refused((a) => { a[1].extra.classes.pop(); });
  refused((a) => { a[1].extra.classes.push(a[1].extra.classes[0]); });
  refused((a) => { a[1].extra.classes.reverse(); });
  refused((a) => { a[1].node.classes[0].cls = 'XX'; });
  for (const cls of HAND_CLASSES) if (cls !== 'AKs') refused((a) => { a[1].extra.classes[1].cls = cls; });
  // Every number of every decision, more and less than it is.
  for (let at = 0; at < lines.length; at += 1) {
    refused((a) => { a[at].node.player = 1 - a[at].node.player; });
    for (const by of [0.25, -0.25]) {
      for (const name of ['pot', 'toCall', 'base']) refused((a) => { a[at].node[name] += by; });
      for (const side of [0, 1]) refused((a) => { a[at].node.commit[side] += by; });
      refused((a) => { a[at].node.actions.at(-1).to += by; });
    }
  }
  // The decision after a check asks the other player the very same.
  const checked = lines.findIndex(({ path }) => path.join() === '0');
  const [{ player: first, path: _root, from: _none, by: _way, ...asked }, { player: second, path: _checked, from: _above, by: _check, ...again }] = [lines[0], lines[checked]];
  assert.deepEqual([asked, first === second], [again, false]);
  const checks = { mix: (line) => line.actions.map((_, action) => (action === 0 ? 1 : 0)) };
  assert.ok(makeItem(LIGHT.spec, end, madeUpAnswers(LIGHT, checks)));
  refused((a) => { a[0] = a[checked]; }, LIGHT, checks);
  refused((a) => { a[1].node.classes[0].freq.pop(); });
  refused((a) => { a[1].node.classes[0].ev[0] = NaN; });
  refused((a) => { a[1].node.classes[0].ev[0] = undefined; });
  refused((a) => { a[1].node.overall = null; });
  assert.ok(lines.length > 2);
  assert.ok(makeItem(LIGHT.spec, end, madeUpAnswers(LIGHT)));
  // A decision too seldom to be shown says so, and nothing more.
  const seldom = { mix: (line, at) => (at === 0 ? [0.9995, 0.0005] : null) };
  const rare = madeUpAnswers(ITEM, seldom).findLastIndex(({ node }) => node.overall === null);
  assert.ok(makeItem(ITEM.spec, end, madeUpAnswers(ITEM, seldom)));
  assert.deepEqual(makeItem(ITEM.spec, end, madeUpAnswers(ITEM, seldom).map((answer, at) => (at === rare ? { node: answer.node } : answer))), makeItem(ITEM.spec, end, madeUpAnswers(ITEM, seldom)));
  for (const reached of [true, undefined, null]) refused((a) => { a[rare].node.reached = reached; }, ITEM, seldom);
  refused((a) => { a[rare].node.classes = a[0].node.classes; }, ITEM, seldom);
});

test('a solve that had not ended is no item: it ends at the goal, or at the last iteration there may be', () => {
  const at = (iterations, gapShare) => changed(ITEM, (content) => { content.end = { iterations, gapShare }; });
  const taken = (content) => { try { decodeItem(bytesOf(content), ITEM.hash); return true; } catch { return false; } };
  for (const [iterations, gap] of [[20, 0], [20, 3000], [120, 2800], [1000, 3000], [1000, 3001], [1000, 5001], [1000, 900_000], [1000, 1e12]]) assert.equal(taken(at(iterations, gap)), true, `${iterations} ${gap}`);
  for (const [iterations, gap] of [[40, 3001], [980, 3001], [0, 0], [10, 0], [130, 100], [1020, 100], [2000, 3001], [-20, 100], [120, -1], [120, 0.5], [120, null], [null, 100], ['120', 100], [1e300, 1], [1000, 1e12 + 1], [1000, 2 ** 53], [1000, 1e300]]) {
    assert.equal(taken(at(iterations, gap)), false, `${iterations} ${gap}`);
  }
  // Measured every twenty iterations, so ended at no other.
  const ends = Array.from({ length: 1101 }, (_, iterations) => iterations).filter((iterations) => taken(at(iterations, 2800)));
  assert.deepEqual(ends, Array.from({ length: 50 }, (_, k) => 20 * (k + 1)));
  for (const end of [null, {}, { iterations: 120 }, { iterations: 120, gapShare: 1, more: 1 }]) refusedOf(ITEM, (content) => { content.end = end; });
  // Nor is one made of it.
  const made = (iterations, gapShare) => makeItem(ITEM.spec, { iterations, gapShare }, madeUpAnswers(ITEM));
  assert.deepEqual([made(120, 0.003), made(1000, 0.0031)].map(({ end }) => end), [{ iterations: 120, gapShare: 3000 }, { iterations: 1000, gapShare: 3100 }]);
  for (const [iterations, share] of [[40, 0.0030000001], [980, 0.0031], [0, 0], [130, 0.001], [1020, 0.001], [undefined, 0.001], [120, undefined]]) assert.throws(() => made(iterations, share), { code: 'LIBRARY_ANSWER_INVALID' }, `${iterations} ${share}`);
});

test('how often each decision comes up follows from the one above it, within what rounding leaves', () => {
  // The first decision mixes two actions half and half and both lead to a decision: [reach of one, reach of the other].
  const lines = flopLines(ITEM.spec.spot);
  const [first, second] = lines.flatMap((line, at) => (line.from === 0 ? [at] : []));
  assert.equal(lines[0].actions.length, 2);
  const even = (a, b) => { const content = structuredClone(madeUpItem(ITEM, { mix: (line, at) => (at === 0 ? [0.5, 0.5] : null) }));
    assert.deepEqual([content.nodes[first][0], content.nodes[second][0]], [500_000, 500_000]);
    // (What is below them moves with them.)
    const move = (at, reach) => { content.nodes[at][0] = reach; lines.forEach((line, k) => { if (line.from === at) move(k, Math.round(reach * content.nodes[at][1][line.by] / 1e4)); }); };
    move(first, a); move(second, b); return content; };
  const taken = (content) => { try { decodeItem(bytesOf(content), ITEM.hash); return true; } catch { return false; } };
  for (const pair of [[500_000, 500_000], [500_050, 499_950], [499_950, 500_050], [500_001, 500_001], [500_051, 499_949]]) assert.equal(taken(even(...pair)), true, String(pair));
  for (const pair of [[500_052, 499_948], [499_948, 500_052], [500_002, 500_001], [500_100, 499_900], [250_000, 250_000]]) assert.equal(taken(even(...pair)), false, String(pair));
  refusedOf(ITEM, (content) => { content.nodes[0][0] = 999_999; }, 'the first decision always comes up');
  refusedOf(ITEM, (content) => { content.nodes[1][0] = 1_000_001; });
  refusedOf(ITEM, (content) => { content.nodes[1][0] = -1; });
  refusedOf(ITEM, (content) => { content.nodes[1][0] += 0.5; });
  // Below a decision that comes up half of the time what rounding leaves is half as much: 26 of a quarter of a million, not 51.
  const [deep] = lines.flatMap((line, k) => (line.from > 0 ? [k] : []));
  for (const [off, whole] of [[26, true], [-26, true], [27, false], [-27, false], [51, false]]) {
    const content = structuredClone(madeUpItem(ITEM, { mix: (line, k) => (k === 0 || k === lines[deep].from ? [0.5, 0.5] : null) }));
    assert.deepEqual([content.nodes[lines[deep].from][0], content.nodes[deep][0]], [500_000, 250_000]);
    content.nodes[deep][0] += off;
    assert.equal(taken(content), whole, String(off));
  }
  // And so do two of them together: below half of the time by no more than one of each.
  const two = flopLines(LIGHT.spec.spot);
  const up = two.findIndex((line, k) => line.from === 0 && two.filter(({ from }) => from === k).length > 1);
  const [one, other] = two.flatMap((line, k) => (line.from === up ? [k] : []));
  const pair = (a, b) => {
    const content = structuredClone(madeUpItem(LIGHT, { mix: (line, k) => {
      if (k === 0) return line.actions.map((_, action) => (action === two[up].by ? 0.5 : 0.5 / (line.actions.length - 1)));
      if (k === up) return line.actions.map((_, action) => ([two[one].by, two[other].by].includes(action) ? 0.5 : 0));
      return k === one || k === other ? line.actions.map((_, action) => (action === 0 ? 1 : 0)) : null;
    } }));
    assert.deepEqual([up, one, other].map((k) => content.nodes[k][0]), [500_000, 250_000, 250_000]);
    const move = (k, reach) => { content.nodes[k][0] = reach; if (reach > 0) two.forEach((line, below) => { if (line.from === k) move(below, Math.round(reach * content.nodes[k][1][line.by] / 1e4)); }); };
    move(one, a); move(other, b);
    try { decodeItem(bytesOf(content), LIGHT.hash); return true; } catch { return false; }
  };
  for (const reaches of [[250_001, 250_001], [250_026, 249_976], [250_002, 250_000]]) assert.equal(pair(...reaches), true, String(reaches));
  for (const reaches of [[250_002, 250_001], [250_001, 250_002], [250_026, 249_977]]) assert.equal(pair(...reaches), false, String(reaches));
  // Even by the least there is: a decision always led to comes up exactly as often as the one above it.
  const at = lines.findIndex(({ from }) => from > 0);
  const always = madeUpItem(ITEM, { mix: (line, k) => (k === 0 ? [0.5, 0.5] : k === lines[at].from ? lines[k].actions.map((_, action) => (action === lines[at].by ? 1 : 0)) : null) });
  assert.deepEqual([always.nodes[lines[at].from][0], always.nodes[at][0]], [500_000, 500_000]);
  assert.equal(taken(always), true);
  always.nodes[at][0] += 1;
  assert.equal(taken(always), false);
});

test('a decision that comes up in less than a thousandth shows no mix, one that comes up more often does', () => {
  // [the share of the first action, whether that decision has a mix]
  const seldom = (share) => madeUpItem(ITEM, { mix: (line, at) => (at === 0 ? (flopLines(ITEM.spec.spot)[1].by === 0 ? [share, 1 - share] : [1 - share, share]) : null) });
  const rare = seldom(0.0005);
  assert.deepEqual(rare.nodes[1].slice(1), [null, []]);
  assert.deepEqual(decodeItem(encodeItem(rare), ITEM.hash), rare);
  for (const none of ['', { length: 0 }, null, {}, 0]) refusedOf(ITEM, (content) => { Object.assign(content, structuredClone(rare)); content.nodes[1][2] = none; }, JSON.stringify(none));
  refusedOf(ITEM, (content) => { Object.assign(content, structuredClone(rare)); content.nodes[1][2] = [[0, 1_000_000, 1, [5000, 5000], [1, 1]]]; }, 'classes of a decision that shows none');
  const shown = structuredClone(rare);
  shown.nodes[1] = [shown.nodes[1][0], [5000, 5000], [[0, 1_000_000, 1, [5000, 5000], [1, 1]]]];
  assert.throws(() => decodeItem(bytesOf(shown), ITEM.hash), INVALID);
  // The last decision has none below it that its mix could be held to: it is refused for how seldom it comes up alone.
  const lone = madeUpItem(ITEM, { mix: (line, at) => (at === 0 ? [0.9995, 0.0005] : null) });
  const last = lone.nodes.length - 1;
  assert.ok(flopLines(ITEM.spec.spot)[last].from === 0);
  assert.deepEqual(lone.nodes[last], [500, null, []]);
  // What it shows does not matter to how often it has to come up.
  for (const [reach, whole] of [[500, true], [450, true], [448, false], [400, false], [0, false]]) {
    const content = structuredClone(lone);
    content.nodes[last][0] = reach;
    if (whole) decodeItem(bytesOf(content), ITEM.hash); else assert.throws(() => decodeItem(bytesOf(content), ITEM.hash), INVALID, String(reach));
  }
  lone.nodes[last] = [500, [5000, 5000], [[0, 1_000_000, 1, [5000, 5000], [1, 1]]]];
  assert.throws(() => decodeItem(bytesOf(lone), ITEM.hash), INVALID);
  const often = structuredClone(seldom(0.01));
  often.nodes[1] = [often.nodes[1][0], null, []];
  assert.throws(() => decodeItem(bytesOf(often), ITEM.hash), INVALID);
  // Exactly a thousandth as written may have been on either side of it.
  const edge = structuredClone(seldom(0.001));
  assert.equal(edge.nodes[1][0], 1000);
  assert.notEqual(edge.nodes[1][1], null);
  decodeItem(bytesOf(edge), ITEM.hash);
  const below = flopLines(ITEM.spec.spot).flatMap((line, at) => (line.path.length > 1 && line.path[0] === flopLines(ITEM.spec.spot)[1].by ? [at] : []));
  edge.nodes[1] = [1000, null, []];
  for (const at of below) assert.deepEqual(edge.nodes[at].slice(1), [null, []]);
  decodeItem(bytesOf(edge), ITEM.hash);
});

test('every number is a whole one in its range, every list as long as the tree says', () => {
  const at = (change) => (content) => { change(content.nodes[0], content.nodes[0][2][0], content); };
  for (const change of [
    (node) => { node.push(1); }, (node) => { node.pop(); }, (node) => { node[1] = []; }, (node) => { node[1].push(0); }, (node) => { node[1][0] = 10_001; }, (node) => { node[1][0] = -1; }, (node) => { node[1][0] = 0.5; }, (node) => { node[1][0] = null; },
    (node) => { node[2] = null; }, (node) => { node[2] = {}; }, (node) => { node[2] = []; }, (node, row) => { row.push(1); }, (node, row) => { row.length = 4; }, (node) => { node[2][0] = null; },
    (node, row) => { row[0] = -1; }, (node, row) => { row[0] = 169; }, (node, row) => { row[0] = 1; }, (node) => { node[2].reverse(); }, (node) => { node[2].at(-1)[0] = 169; }, (node, row) => { row[0] = 0.5; }, (node, row) => { row[1] = 1_000_001; }, (node, row) => { row[1] = -1; }, (node, row) => { row[1] = null; },
    (node, row) => { row[2] = 1.5; }, (node, row) => { row[2] = 1_000_000_001; }, (node, row) => { row[2] = -1_000_000_001; }, (node, row) => { row[2] = '1'; }, (node, row) => { row[3].pop(); }, (node, row) => { row[3][0] = 10_001; }, (node, row) => { row[3][0] = -1; }, (node, row) => { row[3][0] = null; },
    (node, row) => { row[1] = 0.5; }, (node, row) => { row[3][0] = 0.5; }, (node, row) => { row[4][0] = 0.5; }, (node, row) => { row[4].push(1); }, (node, row) => { row[4][0] = 1_000_000_001; }, (node, row) => { row[4][0] = false; }, (node, row, content) => { content.nodes.pop(); }, (node, row, content) => { content.nodes.push(content.nodes[1]); },
    (node, row, content) => { content.nodes = {}; }, (node, row, content) => { content.more = 1; }, (node, row, content) => { delete content.end; }, (node, row, content) => { content.nodes[1] = null; },
  ]) refusedOf(ITEM, at(change), String(change));
  // What lies at the ends of the ranges is taken, and so is a value that is missing, wherever it is: nobody but a new solve
  // could tell them from others.
  for (const change of [(node, row) => { row[2] = 1_000_000_000; row[4][0] = -1_000_000_000; node[2].at(-1)[0] = 168; }, (node) => { for (const row of node[2]) { row[2] = null; row[4] = row[4].map(() => null); row[1] = 0; } }]) {
    const content = changed(ITEM, at(change));
    assert.deepEqual(decodeItem(bytesOf(content), ITEM.hash), content);
  }
});

test('what is at an address is that item: another spot, another spelling, or a spec that is none is refused', () => {
  const content = madeUpItem(ITEM);
  const bytes = encodeItem(content);
  assert.throws(() => decodeItem(bytes, LIGHT.hash), INVALID);
  assert.throws(() => decodeItem(encodeItem(madeUpItem(LIGHT)), ITEM.hash), INVALID, 'whichever of the two addresses is the larger');
  assert.throws(() => decodeItem(bytes, ITEM.hash.toUpperCase()), INVALID);
  assert.throws(() => decodeItem(new TextEncoder().encode(JSON.stringify(content, null, 1)), ITEM.hash), INVALID, 'the same content written otherwise');
  assert.throws(() => decodeItem(new TextEncoder().encode(`\uFEFF${canonicalJson(content)}`), ITEM.hash), INVALID);
  assert.throws(() => decodeItem(Buffer.from(bytes).toString(), ITEM.hash), INVALID, 'a text is no bytes');
  assert.throws(() => decodeItem(Uint8Array.from(bytes).buffer, ITEM.hash), INVALID, 'nor is what lies under them');
  // (What stands for a byte that is no UTF-8 is a character of its own: the byte is not read as one.)
  const odd = itemSpec({ spec: ITEM.spec.spot, source: { ...ITEM.spec.source, id: '\uFFFD' } });
  const written = Buffer.from(encodeItem({ ...content, spec: odd }));
  assert.ok(decodeItem(written, itemHash(odd)));
  const at = written.indexOf(Buffer.from('\uFFFD'));
  assert.throws(() => decodeItem(Buffer.concat([written.subarray(0, at), Buffer.from([0xff]), written.subarray(at + 3)]), itemHash(odd)), INVALID);
  // At the address its own spec has, but not as this version writes one.
  for (const change of [(spec) => { spec.schema = 2; }, (spec) => { spec.kind = 'turn'; }, (spec) => { spec.solve.rules = 2; }, (spec) => { spec.solve.goal = 0.01; }, (spec) => { spec.more = 1; }, (spec) => { spec.source.kind = 'preflop'; },
    (spec) => { spec.spot.board.reverse(); spec.spot.board.push('2c'); }, (spec) => { spec.spot.ranges[0].AA = 7; }, (spec) => { delete spec.spot; }, (spec) => { spec.spot.pot = 1e9; }]) refusedOf(ITEM, (item) => { change(item.spec); }, String(change));
});

test('a content larger than any may be is refused, though everything it says is as it should be', () => {
  // The largest tree a spot may have, and a line for each of the first `most` classes, as long as one can be.
  const { spot, source } = presetItem({ tree: 'standard', depth: 100 }).spec;
  const spec = itemSpec({ spec: { ...spot, tree: { ...spot.tree, bet: [0.1, 0.3, 0.6], raise: [0.5, 1], maxRaises: 3 } }, source });
  const item = { spec, hash: itemHash(spec) };
  const lines = flopLines(spec.spot);
  const filled = (most) => {
    const content = madeUpItem(item, { mix: ({ actions }) => actions.map(() => 1 / actions.length) });
    content.nodes.forEach((node, at) => { if (node[1] !== null) node[2] = HAND_CLASSES.slice(0, most).map((_, cls) => [cls, 1_000_000, -1_000_000_000, lines[at].actions.map(() => 10_000), lines[at].actions.map(() => -1_000_000_000)]); });
    return encodeItem(content);
  };
  const fits = filled(100);
  assert.ok(fits.length < LIBRARY_LIMITS.contentBytes);
  assert.equal(decodeItem(fits, item.hash).nodes.length, lines.length);
  const large = filled(169);
  assert.ok(large.length > LIBRARY_LIMITS.contentBytes);
  assert.throws(() => decodeItem(large, item.hash), INVALID);
  // How large that is: a MiB is still looked at, and a byte more is not.
  assert.throws(() => decodeItem(new Uint8Array(1_048_576), item.hash), { ...INVALID, message: 'what it says' });
  assert.throws(() => decodeItem(new Uint8Array(1_048_577), item.hash), { ...INVALID, message: 'its size' });
});

test('a tree past the limit is not laid out, though a spot may have it', () => {
  const { spot, source } = presetItem({ tree: 'standard', depth: 100 }).spec;
  const tree = (raise) => itemSpec({ spec: { ...spot, tree: { ...spot.tree, bet: [0.1, 0.3, 0.6], raise, maxRaises: 3 } }, source });
  assert.equal(LIBRARY_LIMITS.templateNodes, 20_000);
  assert.ok(flopLines(tree([0.5, 1]).spot).length > 1, 'of 9,557');
  const large = tree([0.3, 0.6, 1]); // of 26,606
  assert.throws(() => flopLines(large.spot), { code: 'SOLVER_TOO_LARGE' });
  const content = { ...madeUpItem(ITEM), spec: large };
  assert.throws(() => decodeItem(bytesOf(content), itemHash(large)), INVALID);
});

test('bytes made up to do harm are refused, soon, whatever they are', () => {
  const { contentBytes } = LIBRARY_LIMITS;
  const started = performance.now();
  const nested = '['.repeat(contentBytes / 2) + ']'.repeat(contentBytes / 2);
  const texts = ['', ' ', 'null', '[]', '{}', '1e999', '{"__proto__":1}', '{"__proto__":{"spec":1},"end":1,"nodes":1}', nested, `[${'0,'.repeat(contentBytes / 2 - 2)}0]`, `{"spec":${nested.slice(0, 1000)}`,
    canonicalJson(madeUpItem(ITEM)).replace(/"nodes":\[\[\d+/, '"nodes":[[1e999'), `${canonicalJson(madeUpItem(ITEM))} `];
  for (const text of texts) assert.throws(() => decodeItem(new TextEncoder().encode(text), ITEM.hash), INVALID, text.slice(0, 40));
  assert.throws(() => decodeItem(new Uint8Array(contentBytes + 1).fill(32), ITEM.hash), INVALID);
  assert.throws(() => decodeItem(new Uint8Array([0xff, 0xfe, 0x7b, 0x7d]), ITEM.hash), INVALID, 'not UTF-8');
  assert.throws(() => decodeItem(null, ITEM.hash), INVALID);
  // A spot whose tree is far larger than any of the library's, asked for at an address of the library: refused by its address.
  const large = changed(ITEM, (content) => { content.spec.spot.tree = { ...content.spec.spot.tree, bet: [0.1, 0.2, 0.3, 0.4], raise: [0.3, 0.6, 0.9], maxRaises: 4 }; content.spec.spot.stack = 1000; });
  assert.throws(() => decodeItem(bytesOf(large), ITEM.hash), INVALID);
  assert.ok(performance.now() - started < 10_000, 'soon');
  assert.equal({}.spec, undefined);
});

test('one bit changed anywhere in the text of an item is noticed, or it is another text of its own', () => {
  // (In a file the SHA-256 of the content finds every one of them: library-store.test.js. Here: the reader alone throws or gives a
  // content that is not the first one, and never the first one under changed bytes.)
  const content = madeUpItem(ITEM);
  const bytes = encodeItem(content);
  for (let at = 0; at < bytes.length; at += 7) {
    const damaged = Uint8Array.from(bytes);
    damaged[at] ^= 1 << (at % 8);
    let read = null;
    try { read = decodeItem(damaged, ITEM.hash); } catch (error) { assert.equal(error.code, 'LIBRARY_ITEM_INVALID'); }
    if (read !== null) assert.notDeepEqual(read, content);
  }
});
