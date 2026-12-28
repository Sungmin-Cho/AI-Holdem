// #498 PR-C2 (DESIGN §14.3.6, §14.3.7, §14.3.10 E13): the calibration's runs from end to end, on flops nobody solved — a stand-in gives every
// hand its share, so what the table and the verdict are made from is known. No solver, no table of three seats, a dozen flops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { CALIBRATION_FLOPS, drawnByValidation, flopsOf, loadPlan, loadRanges, main, measureCode, measureSources, openedAs, readFlop, releaseHash, reportOf, situationName, verdictOf } from '../tools/calibrate-eqr.js';
import { FLOP_STOP, digestOf, flopTask, solveCode, solveFlop, solveSources } from '../tools/eqr-flop-solve.js';
import { everyFlop } from '../tools/eqr-flop-sums.js';
import { HANDS, canonicalFlop, facingOf, flopClasses, flopPopulation, handClass, handIndex, solveRange } from '../training/preflop-solver/eqr-measure.js';
import { UNIT } from '../training/preflop-solver/eqr-verdict.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { lazyTree } from '../training/solver/kernel-tree.js';
import { buildEqrTable, gridDefinition, realization } from '../training/preflop-solver/eqr.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { HAND_CLASSES, cardInt, cardStr, comboCount } from '../shared/poker-eval.js';
import { canonicalJson } from '../training/preflop-solver/identity.js';

const bytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const PAIR = jointModel(2, { pair: pairSource(openAllin2(bytes, createHash('sha256').update(bytes).digest('hex'))) });
const named = (name) => canonicalFlop([0, 2, 4].map((at) => cardInt(name.slice(at, at + 2)))).map(cardStr).join('');
const LISTED = CALIBRATION_FLOPS.map(named);
// what the stand-in population is: the calibration's eight and six others
const OTHERS = ['AsKs2s', '8s8h3d', 'QsTh6d', '7s5s4h', 'JsTs9h', 'AsAh5d'].map(named);
const population = (without = []) => {
  const flops = flopClasses().filter((flop) => [...LISTED, ...OTHERS].includes(flop.name) && !without.includes(flop.name));
  return { flops, total: flops.reduce((sum, flop) => sum + flop.count, 0) };
};
const scatter = (...ints) => { let x = 2166136261; for (const i of ints) x = Math.imul(x ^ i, 16777619) >>> 0; x ^= x >>> 13; x = Math.imul(x, 2654435761) >>> 0; return x / 2 ** 32; };

const at = (seats, bb, cell, index, extra = {}) => ({ seats, bb, ante: 100, history: `h${index}`, cell, group: seats === 2 ? '2IP' : '3IP', why: 'most reached', index, boards: 8, ...extra });
const PLAN = Object.freeze({
  sha: 'a plan of the test',
  calibration: ['limped/b4', 'raised/b3', '3bet/b3', '4bet/b2'].flatMap((cell) => [at(2, 25, cell, 0), at(6, 25, cell, 1)]),
  validation: [at(2, 30, 'raised/b3', 0), at(4, 30, 'raised/b3', 1)],
  reserve: [at(2, 50, 'raised/b3', 0)],
});
const POTS = { 'limped/b4': [0, 4, 300, 1500], 'raised/b3': [1, 3, 600, 1800], '3bet/b3': [2, 3, 1500, 4500], '4bet/b2': [3, 2, 3000, 5000] };
/** The ranges of a pass, as `ranges` would have written them. */
function writeRanges(out, pass, situations, eqr) {
  const rows = situations.map((one, s) => {
    const [potType, band, pot, behind] = POTS[one.cell];
    const reach = [0, 1].map((p) => Array.from({ length: 169 }, (_, c) => (scatter(c, p, s, pass.length) < 0.3 ? 0 : Math.round(scatter(c, p, s) * 1e6))));
    return { name: situationName(one), ...one, potType, band, pot, behind, reach, ranges: reach.map((row) => solveRange(row.map((x) => x / 1e6))), flops: flopsOf(one, pass, { population, used: drawnByValidation(PLAN, population) }) };
  });
  fs.mkdirSync(path.join(out, pass), { recursive: true });
  fs.writeFileSync(path.join(out, pass, 'ranges.json'), JSON.stringify({ schema: 1, pass, plan: PLAN.sha, code: measureCode(), eqr, situations: rows }));
  return rows;
}
/** A solve nobody made: every hand of a player takes `share(p, class, flop)` of the pot. */
const standIn = (share, seen = []) => async ({ task }) => {
  const cards = canonicalFlop([0, 2, 4].map((i) => cardInt(task.flop.slice(i, i + 2))));
  seen.push(`${task.pot}|${task.flop}`);
  return { iterations: 60, gap: 0.005, engine: null, bytes: 1,
    players: [0, 1].map((p) => { const facing = facingOf(cards, task.ranges[1 - p]); return { facing, share: Float64Array.from({ length: HANDS }, (_, h) => (facing[h] > 0 ? share(p, handClass(h), task.flop) : NaN)) }; }) };
};
const folder = (t) => { const out = fs.mkdtempSync(path.join(os.tmpdir(), 'eqr-')); t.after(() => fs.rmSync(out, { recursive: true, force: true })); return out; };
const quiet = () => {};
const run = (out, solveFlop, ...argv) => main([...argv, '--out', out, '--threads', '2'], { log: quiet, plan: PLAN, population, solveFlop });
const read = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));

test('the frozen plan: its hash, its situations, and the flops each is solved on', () => {
  const plan = loadPlan();
  assert.equal(plan.sha, '001f2ac651f9ceec33201ba72f84c7991b89a69602b5311a0f49480f7b573c0c');
  assert.deepEqual([plan.calibration.length, plan.validation.length, plan.reserve.length], [39, 24, 24]);
  const games = (list) => new Set(list.map(({ seats, bb, ante }) => `${seats}|${bb}|${ante}`));
  const [c, v, r] = [plan.calibration, plan.validation, plan.reserve].map(games);
  assert.ok([...v].every((game) => !c.has(game)) && [...r].every((game) => !c.has(game) && !v.has(game)), 'no game is in two of the lists');
  assert.ok([...plan.calibration, ...plan.validation, ...plan.reserve].every(({ seats }) => seats !== 3));
  // a calibration cell with three situations or more: every other flop from the situation's own on; two in the first pass
  const cell = plan.calibration.filter((one) => one.cell === 'raised/b4');
  assert.deepEqual(cell.map(({ group, why }) => `${group} ${why}`), ['3IP most reached', '3IP narrow', '2IP most reached', '2OOP most reached']);
  assert.deepEqual(cell.map((one) => flopsOf(one, 'p2').map(({ name }) => LISTED.indexOf(name))), [[0, 2, 4, 6], [1, 3, 5, 7], [2, 4, 6, 0], [3, 5, 7, 1]]);
  assert.deepEqual(flopsOf(cell[1], 'p1').map(({ name }) => LISTED.indexOf(name)), [1, 5]);
  assert.deepEqual(flopsOf(plan.calibration[0], 'p2').map(({ k, name }) => [k, LISTED.indexOf(name)]), [0, 1, 2, 3, 4, 5, 6, 7].map((k) => [k, k]));
  // the draws of a validation: the first and the last of the list, none of the calibration's flops
  const first = flopsOf(plan.validation[0], 'validation');
  const last = flopsOf(plan.validation.at(-1), 'validation');
  assert.equal(situationName(plan.validation[0]), '2|20|100|0l 1k');
  assert.equal(situationName(plan.validation[23]), '4|60|100|0r230 1r690 2f 3f 0c');
  assert.deepEqual([first[0].name, last[7].name], ['4s8hAd', '5s6s7h']);
  assert.deepEqual([...CALIBRATION_FLOPS], ['Jc8c4d', '9c7d3h', 'AcQdTc', 'Kc4d4h', 'Qc5d2d', 'AcTd5h', 'JcJd7c', 'KcTd5c']);
  const drawn = drawnByValidation(plan);
  assert.equal(drawn.length, 192);
  assert.ok(drawn.every((name) => !LISTED.includes(name)));
  // the reserve leaves out what either has seen
  for (const one of plan.reserve) for (const { name } of flopsOf(one, 'reserve', { used: drawn })) assert.ok(!LISTED.includes(name) && !drawn.includes(name), name);
  assert.equal(flopPopulation(LISTED).total, 21980);
});

test('E13: from solved flops to the table and the verdict; what the validation measures reaches neither the table nor another draw', async (t) => {
  const out = folder(t);
  // Out of position every class takes 0.4 of the pot, in position 0.6 (with a little of each class's own), so v1 is wrong and a table can be right.
  const truth = (p, c) => (p === 0 ? 0.4 : 0.6) + 0.05 * (scatter(c, 5) - 0.5) * (p === 0 ? 1 : -1);
  const calibration = writeRanges(out, 'p2', PLAN.calibration, { id: 'v1', hash: 'h' });
  const seen = [];
  await run(out, standIn(truth, seen), 'flops', '--pass', 'p2');
  assert.equal(seen.length, 64);
  await run(out, null, 'sums', '--pass', 'p2');
  await run(out, null, 'fit', '--pass', 'p2');
  const tableText = fs.readFileSync(path.join(out, 'p2', 'table.json'), 'utf8');
  const table = buildEqrTable(gridDefinition(JSON.parse(tableText)));
  assert.equal(table.definition.grid.length, 4);
  // what it was made from is part of it
  const digest = (...parts) => createHash('sha256').update(fs.readFileSync(path.join(...parts))).digest('hex');
  const { source } = table.definition;
  assert.deepEqual([source.measured, source.curves, source.code, source.pass], [digest(out, 'p2', 'measured.json'), digest(out, 'p2', 'curves.json'), measureCode(), 'p2']);
  const measured = read(out, 'p2', 'measured.json');
  assert.ok(measured.situations.every((one, s) => JSON.stringify(one.ranges) === JSON.stringify(calibration[s].ranges.map((row) => row.map((x) => Math.round(x * 1e4))))), 'the ranges the flops were solved with');
  assert.ok(measured.situations.every((one, s) => one.name === calibration[s].name && one.shares[0].every((x, c) => Math.abs(x / 1e4 - truth(0, c)) < 0.02)));

  // The validation, on another truth: a table that had seen it would be another table.
  const other = (p, c, flop) => truth(p, c) + (p === 0 ? 0.01 : -0.01) * (1 + scatter(LISTED.length, flop.charCodeAt(0), flop.charCodeAt(2)));
  writeRanges(out, 'validation', PLAN.validation, { id: table.id, hash: table.hash });
  await run(out, standIn(other), 'flops', '--pass', 'validation');
  await run(out, null, 'sums', '--pass', 'validation');
  const file = path.join(out, 'p2', 'table.json');
  await assert.rejects(run(out, null, 'verdict', '--pass', 'validation', '--table', file), /was not opened for v2-p2/);
  fs.writeFileSync(path.join(out, 'validation', 'opened.json'), JSON.stringify(openedAs(table)));
  await run(out, null, 'verdict', '--pass', 'validation', '--table', file);
  const stored = read(out, 'validation', 'validation.json');
  assert.equal(fs.readFileSync(file, 'utf8'), tableText);
  assert.deepEqual(stored.candidate, { id: 'v2-p2', hash: table.hash, release: releaseHash(table) });
  assert.ok(stored.situations.every(({ draws }) => draws.flat(2).some((x) => x % 100 !== 0)), 'the draws are kept to the millionth: a verdict turns on less than a ten-thousandth');
  assert.ok(stored.verdict.v1.squared > stored.verdict.candidate.squared);
  const again_ = (changed, by = table) => verdictOf(changed, by, PLAN, { population });
  assert.deepEqual(again_(stored), stored.verdict, 'the verdict is of the whole numbers that are kept');
  // the same table once it is the product's v2: the same verdict; one number of it changed: none
  const product = buildEqrTable(gridDefinition({ ...JSON.parse(tableText), id: 'v2' }));
  assert.notEqual(product.hash, table.hash);
  assert.equal(product.hash, stored.candidate.release);
  assert.deepEqual(again_(stored, product), stored.verdict);
  const bent = JSON.parse(tableText);
  bent.cells[0].two[0][0] += 1;
  assert.throws(() => again_(stored, buildEqrTable(gridDefinition({ ...bent, id: 'v2' }))), /another table/);
  // of the plan, and of its draws: another plan, a flop that was not drawn, two draws the other way round, one draw fewer
  const change = (make) => { const copy = structuredClone(stored); make(copy.situations[0], copy); return copy; };
  for (const make of [(one, file) => { file.plan = 'another'; }, (one) => { one.flops[2] = LISTED[0]; }, (one) => { one.flops = [...one.flops].reverse(); }, (one) => { one.draws.pop(); }, (one) => { one.band = 4; }, (one, file) => { file.situations.reverse(); }]) assert.throws(() => again_(change(make)), /not of this plan|not the planned situation/, String(make));
  assert.ok(stored.situations.some(({ flops }) => new Set(flops).size < flops.length), 'a flop drawn twice counts twice');

  // One draw of one situation changed: that draw's estimate changes, and nothing else of what was estimated.
  const ranges = read(out, 'validation', 'ranges.json');
  const { key } = flopTask(ranges.situations[1], ranges.situations[1].flops[3].name, 'light');
  const same = ranges.situations[1].flops.filter(({ name }) => name === ranges.situations[1].flops[3].name).map(({ k }) => k);
  const target = path.join(out, 'flops', `${key}.json`);
  const kept = fs.readFileSync(target, 'utf8');
  fs.rmSync(target);
  await run(out, async (one) => ({ ...await standIn((p) => (p === 0 ? 0.3 : 0.7))(one), iterations: 100, gap: 0.012 }), 'flops', '--pass', 'validation');
  assert.notEqual(fs.readFileSync(target, 'utf8'), kept);
  await run(out, null, 'verdict', '--pass', 'validation', '--table', file);
  const again = read(out, 'validation', 'validation.json');
  assert.equal(again.report.over, same.length, 'a solve that stopped above its gap is counted, a draw at a time');
  again.situations.forEach((one, s) => one.draws.forEach((draw, k) => assert.equal(JSON.stringify(draw) === JSON.stringify(stored.situations[s].draws[k]), !(s === 1 && same.includes(k)), `situation ${s}, draw ${k}`)));
  assert.equal(fs.readFileSync(file, 'utf8'), tableText);

  // Four seats are said as the solver would say them, seats apart (each class of the other range by its combos alone); two seats by real
  // deals. By hand, from the table's own rows.
  const byHand = (one, seatsApart) => {
    const ranges_ = one.ranges.map((row) => row.map((x) => x / 1e4));
    const R = [0, 2].map((rel) => (c) => realization(table, 2, one.potType, one.band, rel, c));
    const share = (a, b) => { const e = PAIR.pairE[a * 169 + b]; return (e * R[0](a)) / (e * R[0](a) + (1 - e) * R[1](b)); };
    const weigh = (a, b, other) => (seatsApart ? comboCount(HAND_CLASSES[other]) : PAIR.pairW[a * 169 + b]);
    const m = [0, 1].map((p) => HAND_CLASSES.map((_, c) => {
      let taken = 0;
      let met = 0;
      for (let o = 0; o < 169; o += 1) { const [a, b] = p === 0 ? [c, o] : [o, c]; const w = weigh(a, b, o) * ranges_[1 - p][o]; if (w > 0) { taken += w * (p === 0 ? share(a, b) : 1 - share(a, b)); met += w; } }
      return taken / met;
    }));
    const deals = [new Array(169).fill(0), new Array(169).fill(0)];
    let all = 0;
    for (let a = 0; a < 169; a += 1) for (let b = 0; b < 169; b += 1) { const w = (PAIR.pairW[a * 169 + b] * one.reach[0][a] * one.reach[1][b]) / 1e12; deals[0][a] += w; deals[1][b] += w; all += w; }
    let sum = 0;
    for (let k = 0; k < 8; k += 1) for (let l = 0; l < 8; l += 1) if (k !== l) for (const p of [0, 1]) for (let c = 0; c < 169; c += 1) sum += (deals[p][c] / all / 2) * (m[p][c] - one.draws[k][p][c] / 1e6) * (m[p][c] - one.draws[l][p][c] / 1e6);
    return sum / 56;
  };
  const [two, four] = stored.situations;
  assert.deepEqual([two.seats, four.seats], [2, 4]);
  const rows = stored.verdict.rows.map(({ candidate }) => candidate);
  const unit = (x) => Math.round(x * UNIT);
  assert.deepEqual(rows, [unit(byHand(two, false)), unit(byHand(four, true))]);
  assert.notEqual(rows[1], unit(byHand(four, false)), 'the two ways are told apart here');
  // the report: real cards at four seats, nothing new at two; every cell; the flops that were drawn; the reach without the floor is something else
  const { report } = stored;
  assert.deepEqual(report.situations.map(({ realCards }) => realCards.candidate.squared), [rows[0], unit(byHand(four, false))]);
  assert.deepEqual(report.cells.map(({ cell, situations }) => [cell, situations]), [['raised/b3', 2]]);
  assert.equal(report.cells[0].candidate.squared, Math.round((rows[0] + rows[1]) / 2));
  assert.deepEqual(['realCards', 'withoutFloor', 'strong'].map((key) => report.cells[0][key].candidate.squared), ['realCards', 'withoutFloor', 'strong'].map((key) => Math.round((report.situations[0][key].candidate.squared + report.situations[1][key].candidate.squared) / 2)));
  // a class measured at 0.97 of the pot in the mean is not above it, a millionth more is
  const strong = (add) => { const copy = structuredClone(stored); copy.situations[0].draws.forEach((draw, k) => { draw[0] = draw[0].map(() => [950146, 952259, 954372, 956485, 958598, 960711, 962824, 1064605][k] + (k === 0 ? add : 0)); }); return reportOf(copy, table, stored.verdict).situations[0].strong.deals; };
  assert.deepEqual([strong(0), strong(1)], [0, 500000]);
  assert.equal(report.flops, new Set(stored.situations.flatMap(({ flops }) => flops)).size);
  assert.ok(report.situations.every(({ withoutFloor, carried, widest }, s) => withoutFloor.candidate.squared !== rows[s] && carried.squared > 0 && stored.situations[s].flops[widest.k] === widest.flop));
  assert.deepEqual(reportOf(stored, product, stored.verdict), report);
  assert.deepEqual([report.over, stored.situations.map(({ over }) => over), measured.situations.every(({ over }) => over === 0)], [0, [0, 0], true]);

  // The table of another pass is not judged by these ranges, and a draw that is missing makes no verdict.
  await assert.rejects(run(out, null, 'verdict', '--pass', 'validation', '--table', 'v1'), /were not solved with the candidate/);
  fs.rmSync(target);
  await assert.rejects(run(out, null, 'verdict', '--pass', 'validation', '--table', file), /is not solved yet/);
});

test('E13: stopped and gone on with is the same table; a file half written, or of other ranges, is not read', async (t) => {
  const truth = (p, c) => (p === 0 ? 0.45 : 0.55) + 0.02 * (scatter(c, 9) - 0.5);
  const [whole, parts] = [folder(t), folder(t)];
  for (const out of [whole, parts]) writeRanges(out, 'p1', PLAN.calibration, { id: 'v1', hash: 'h' });
  await run(whole, standIn(truth), 'flops', '--pass', 'p1');
  // no second to spare: nothing is started; then a solve that fails after three; then the rest
  const none = [];
  assert.equal(await main(['flops', '--out', parts, '--pass', 'p1', '--seconds', '1'], { log: quiet, plan: PLAN, population, solveFlop: standIn(truth, none) }), 16);
  assert.equal(none.length, 0);
  let left = 3;
  await assert.rejects(run(parts, async (one) => { if (left === 0) throw new Error('the machine went to sleep'); left -= 1; return standIn(truth)(one); }, 'flops', '--pass', 'p1'), /went to sleep/);
  const solved = fs.readdirSync(path.join(parts, 'flops'));
  assert.equal(solved.length, 3);
  // (what a stop left beside a name is no solve of it)
  fs.renameSync(path.join(parts, 'flops', solved[0]), path.join(parts, 'flops', `${solved[0]}.1234.tmp`));
  const rest = [];
  await run(parts, standIn(truth, rest), 'flops', '--pass', 'p1');
  assert.equal(rest.length, 14);
  for (const out of [whole, parts]) { await run(out, null, 'sums', '--pass', 'p1'); await run(out, null, 'fit', '--pass', 'p1'); }
  assert.equal(fs.readFileSync(path.join(parts, 'p1', 'table.json'), 'utf8'), fs.readFileSync(path.join(whole, 'p1', 'table.json'), 'utf8'));

  // other ranges for the same histories and flops: other solves, and sums that are refused
  const ranges = read(parts, 'p1', 'ranges.json');
  const before = flopTask(ranges.situations[0], ranges.situations[0].flops[0].name, 'light');
  ranges.situations[0].ranges[0][5] = ranges.situations[0].ranges[0][5] === 1 ? 0.5 : 1;
  fs.writeFileSync(path.join(parts, 'p1', 'ranges.json'), JSON.stringify(ranges));
  const after = flopTask(ranges.situations[0], ranges.situations[0].flops[0].name, 'light');
  assert.notEqual(after.key, before.key);
  assert.equal(readFlop(parts, after), null);
  await assert.rejects(run(parts, null, 'fit', '--pass', 'p1'), /the sums are not of these ranges/);
  // sums made by other code of the estimate: their key says so
  const sums = read(whole, 'p1', 'sums.json');
  assert.equal(sums.key, createHash('sha256').update(canonicalJson({ code: contentsOf(measureSources()), ranges: read(whole, 'p1', 'ranges.json').situations.map((one) => one.ranges), without: [] })).digest('hex'));
  fs.writeFileSync(path.join(whole, 'p1', 'sums.json'), JSON.stringify({ ...sums, key: 'f'.repeat(64) }));
  await assert.rejects(run(whole, null, 'fit', '--pass', 'p1'), /or were made by other code/);
  // a file under a name that is not of what it holds
  fs.copyFileSync(path.join(parts, 'flops', `${before.key}.json`), path.join(parts, 'flops', `${after.key}.json`));
  assert.throws(() => readFlop(parts, after), /not a solve of its name/);
  // ranges made by other code: neither solved with, nor added up, nor fitted to; and a table that other code fitted
  const others = JSON.stringify({ ...read(parts, 'p1', 'ranges.json'), code: 'e'.repeat(64) });
  fs.writeFileSync(path.join(parts, 'p1', 'ranges.json'), others);
  const asked = [];
  for (const command of ['flops', 'sums', 'fit']) await assert.rejects(run(parts, standIn(truth, asked), command, '--pass', 'p1'), /the ranges of p1 were made by other code/, command);
  assert.equal(asked.length, 0);
  assert.equal(read(whole, 'p1', 'table.json').source.code, measureCode());
  // ranges of another plan
  fs.writeFileSync(path.join(parts, 'p1', 'ranges.json'), JSON.stringify({ ...ranges, plan: 'another' }));
  await assert.rejects(run(parts, standIn(truth), 'flops', '--pass', 'p1'), /not of this plan/);
});

// ---- the adapters ---------------------------------------------------------------------------------------------------------
/** A preflop solver that has solved nothing: every action of every class has the probability `chance(node, action, class)` before they are made to add up. */
const preflopStandIn = (chance, { confirmed = true, seen = [] } = {}) => async ({ spec, tables }) => {
  const tree = buildTree(spec, tables);
  const strategy = new Float64Array(tree.edges * 169);
  for (const node of tree.nodes) for (let c = 0; c < 169; c += 1) {
    const all = node.actions.map((_, i) => chance(node, i, c));
    const total = all.reduce((a, b) => a + b, 0);
    all.forEach((x, i) => { strategy[(node.edge0 + i) * 169 + c] = x / total; });
  }
  seen.push(spec);
  return { step: async () => ({ done: true }), close: async () => ({ confirmed }), result: async () => ({ converged: true, iterations: 25, hashes: { model: { classes: 169 } }, nodes: tree.nodes.map(({ seat, history, actions }) => ({ seat, history, actions: [...actions] })), strategy }) };
};
const DUEL = Object.freeze({ sha: 'a plan of two seats', calibration: [{ seats: 2, bb: 25, ante: 100, history: '0r250 1c', cell: 'raised/b3', group: '2IP', why: 'most reached', index: 0, boards: 8 }, { seats: 2, bb: 15, ante: 100, history: '0l 1k', cell: 'limped/b4', group: '2', why: 'most reached', index: 0, boards: 8 }], validation: [], reserve: [] });

test('E13: from a preflop result to the ranges of its flop solves: who acts first, each class\'s own way there, rounded once; a solver not seen to end starts nothing', async (t) => {
  const out = folder(t);
  // (of 25BB the small blind raises, the big blind calls: the big blind acts first on the flop)
  const chance = (node, i, c) => 1 + ((c * 7 + i * 5 + node.history.length * 3) % 11);
  const seen = [];
  const go = (extra = {}, ...argv) => main(['ranges', '--out', out, '--pass', 'p1', ...argv], { log: quiet, plan: DUEL, startPreflop: preflopStandIn(chance, { seen }), ...extra });
  await go();
  assert.deepEqual(seen.map(({ stacks, ante }) => [stacks[0], stacks[1], ante]), [[2500, 2500, 100], [1500, 1500, 100]]);
  const { situations, eqr } = read(out, 'p1', 'ranges.json');
  assert.equal(eqr.id, 'v1');
  const [raised, limped] = situations;
  assert.deepEqual([raised.pot, raised.behind, limped.pot, limped.behind], [600, 2150, 300, 1300]);
  const part = (history, actions, code, c) => { const weights = actions.map((_, i) => 1 + ((c * 7 + i * 5 + history.length * 3) % 11)); return weights[actions.indexOf(code)] / weights.reduce((a, b) => a + b, 0); };
  for (let c = 0; c < 169; c += 1) {
    const [call, open] = [part('0r250', ['f', 'c', 'r750', 'a'], 'c', c), part('', ['f', 'l', 'r250', 'a'], 'r250', c)];
    assert.deepEqual([raised.reach[0][c], raised.reach[1][c]], [Math.round(call * 1e6), Math.round(open * 1e6)], HAND_CLASSES[c]);
    assert.deepEqual([raised.ranges[0][c], raised.ranges[1][c]], [call, open].map((x) => Math.max(0.0005, Math.round(x * 1e4) / 1e4)));
  }
  // a reach a hair under a half of a ten-thousandth: 0.0034, where rounding the millionths would make it 0.0035
  const fine = 0.0034498846167;
  await go({ startPreflop: preflopStandIn((node, i, c) => (node.history === '0r250' && c === 5 ? [1 - fine, fine, 0, 0][i] : 1)) });
  const close = read(out, 'p1', 'ranges.json').situations[0];
  assert.deepEqual([close.reach[0][5], close.ranges[0][5]], [3450, 0.0034]);
  await assert.rejects(go({ startPreflop: preflopStandIn(chance, { confirmed: false }) }), /was not seen to end/);
});

/**
 * A flop solver that has solved nothing. The first player takes action a of the root as often as `first[a]` says, every other hand the other way round, and
 * wins `worth[a]` of the pot with it; the second answers each way as often (`tilt`: its first answer more often, its last less) and loses that, a little more with its first answer
 * and less with the others. `gaps`: how far from an equilibrium it says it is, each time it is asked.
 */
function flopStandIn({ gaps = [0.005], first = [0.25, 0.75], worth = [0.2, -0.1], tilt = 0, confirmed = true, seen = {} } = {}) {
  return async ({ kernelSpot, threads }) => {
    Object.assign(seen, { kernelSpot, threads, checks: [], closed: 0 });
    const { hands, pot } = kernelSpot;
    const lazy = lazyTree(kernelSpot);
    const child = lazy.root.children;
    assert.equal(child.length, first.length);
    const at = new Map([[JSON.stringify(lazy.addressOf(lazy.root)), -1], ...child.map((node, a) => [JSON.stringify(lazy.addressOf(node)), a])]);
    const count = (p) => hands[p].c1.length;
    const met = (p, weights) => Float64Array.from({ length: count(p) }, (_, i) => {
      let sum = 0;
      for (let k = 0; k < weights.length; k += 1) if (![hands[1 - p].c1[k], hands[1 - p].c2[k]].some((card) => card === hands[p].c1[i] || card === hands[p].c2[i])) sum += weights[k];
      return sum;
    });
    const solver = { iteration: 0, engine: null,
      iterate: async () => { solver.iteration += 1; },
      exploitability: async () => { seen.checks.push(solver.iteration); return gaps[Math.min(seen.checks.length, gaps.length) - 1] * pot; },
      strategies: async (list) => list.map((address) => {
        const a = at.get(JSON.stringify(address));
        const ways = a === -1 ? first : child[a].children.map((_, b, { length }) => 1 / length + (b === 0 ? tilt : b === length - 1 ? -tilt : 0));
        const n = count(a === -1 ? 0 : 1);
        return Float64Array.from({ length: ways.length * n }, (_, k) => (a === -1 && (k % n) % 2 === 1 ? ways[1 - Math.floor(k / n)] : ways[Math.floor(k / n)]));
      }),
      valuesBelow: async (address, p, weights) => {
        const a = at.get(JSON.stringify(address));
        assert.equal(p, a === -1 ? 0 : 1);
        const facing = met(p, weights);
        if (p === 0) return worth.map((part) => facing.map((x) => part * pot * x));
        return child[a].children.map((_, b, { length }) => facing.map((x) => (-worth[a] + 0.01 * (b === 0 ? length - 1 : -1)) * pot * x));
      },
      close: async () => { seen.closed += 1; return { confirmed }; } };
    return solver;
  };
}
const TASK = (() => { const rows = [['AA', 'KQs', '76s'], ['KK', 'AKo', 'T9s']].map((names) => HAND_CLASSES.map((name) => (names.includes(name) ? 0.5 : 0.0005))); return flopTask({ pot: 300, behind: 1300, ranges: rows }, '4s8hJd', 'light').task; })();

test('E13: from a solve\'s values to the shares of its hands: chips as big blinds, both players, the pot they take between them', async () => {
  const seen = {};
  const { iterations, gap, players } = await solveFlop({ task: TASK, threads: 3 }, { startSolver: flopStandIn({ seen }) });
  assert.deepEqual([iterations, gap, seen.threads, seen.closed], [60, 0.005, 3, 1]);
  assert.deepEqual([seen.kernelSpot.pot, seen.kernelSpot.stack], [3, 13]);
  // the first player wins 0.25 x 0.2 - 0.75 x 0.1 of the pot with one hand and 0.75 x 0.2 - 0.25 x 0.1 with the next; the second loses to each hand it can
  // meet what that hand wins
  const { hands } = seen.kernelSpot;
  const wins = Array.from(hands[0].c1, (_, i) => (i % 2 === 0 ? 0.25 * 0.2 - 0.75 * 0.1 : 0.75 * 0.2 - 0.25 * 0.1));
  const cards = canonicalFlop([cardInt('4s'), cardInt('8h'), cardInt('Jd')]);
  for (const p of [0, 1]) {
    const { facing, share } = players[p];
    assert.equal(facing.length, HANDS);
    assert.deepEqual([...facing].map((x) => x.toFixed(9)), [...facingOf(cards, TASK.ranges[1 - p])].map((x) => x.toFixed(9)));
    const at_ = new Map(Array.from(hands[p].c1, (card, i) => [handIndex(card, hands[p].c2[i]), i]));
    facing.forEach((x, h) => { if (x > 0) assert.ok(at_.has(h)); else assert.ok(Number.isNaN(share[h])); });
    for (const [h, i] of at_) {
      let want = wins[i];
      if (p === 1) {
        let met = 0;
        let lost = 0;
        hands[0].c1.forEach((card, k) => { if ([card, hands[0].c2[k]].some((one) => one === hands[1].c1[i] || one === hands[1].c2[i])) return; met += hands[0].weight[k]; lost += hands[0].weight[k] * wins[k]; });
        want = -lost / met;
      }
      assert.ok(Math.abs(share[h] - 0.5 - want) < 1e-9, `${p} ${h}: ${share[h] - 0.5} and ${want}`);
    }
  }
  assert.ok(Number.isNaN(players[0].share[handIndex(cardInt('4s'), cardInt('Ah'))]), 'a card of the flop');
  // values that do not add up to the pot are no result
  await assert.rejects(solveFlop({ task: TASK, threads: 1 }, { startSolver: flopStandIn({ tilt: 0.1 }) }), /of the pot/);
});

test('E13: a flop solve is looked at after 60, 80 and 100 iterations and stops where it is near enough; one whose workers are not seen to end is no result', async () => {
  assert.deepEqual([FLOP_STOP.checks, FLOP_STOP.gap], [[60, 80, 100], 0.01]);
  for (const [gaps, checks] of [[[0.01], [60]], [[0.0101, 0.009], [60, 80]], [[0.02, 0.015, 0.012], [60, 80, 100]]]) {
    const seen = {};
    const { iterations, gap } = await solveFlop({ task: TASK, threads: 1 }, { startSolver: flopStandIn({ gaps, seen }) });
    assert.deepEqual([seen.checks, iterations], [checks, checks.at(-1)]);
    assert.ok(Math.abs(gap - gaps.at(-1)) < 1e-12);
  }
  await assert.rejects(solveFlop({ task: TASK, threads: 1 }, { startSolver: flopStandIn({ confirmed: false }) }), /was not seen to end/);
});

test('E3: the sums of every flop: what each hand of a player meets of the other\'s range, by how many flops each stands for, whoever adds them up', async () => {
  const flops = flopClasses().filter(({ name }) => [...LISTED, ...OTHERS].includes(name)).map(({ cards, count }) => ({ cards, count }));
  const situations = [0, 1].map((s) => [0, 1].map((p) => Array.from({ length: 169 }, (_, c) => 0.01 + scatter(c, p, s))));
  const one = await everyFlop({ flops, situations }, 1);
  assert.deepEqual(await everyFlop({ flops, situations }, 3), one);
  for (const s of [0, 1]) for (const p of [0, 1]) {
    const met = new Array(169).fill(0);
    for (const { cards, count } of flops) facingOf(cards, situations[s][1 - p]).forEach((w, h) => { met[handClass(h)] += count * w; });
    met.forEach((x, c) => assert.ok(Math.abs(one[s][p].mass[c] - x) < 1e-9 * x, `${s} ${p} ${HAND_CLASSES[c]}`));
  }
});

test('E13: the reserve is added up over the flops that neither the calibration nor the validation took, and a flop drawn twice is solved once', async (t) => {
  const out = folder(t);
  const [one] = writeRanges(out, 'reserve', PLAN.reserve, { id: 'v2-p2', hash: 'h' });
  const drawn = drawnByValidation(PLAN, population);
  const left = population([...new Set([...LISTED, ...drawn])]);
  assert.ok(left.flops.length >= 1 && left.flops.length < population(LISTED).flops.length);
  await run(out, null, 'sums', '--pass', 'reserve');
  const stored = read(out, 'reserve', 'sums.json');
  assert.equal(stored.total, left.total);
  const [[sums]] = await everyFlop({ flops: left.flops, situations: [one.ranges] }, 1);
  assert.equal(stored.sums[0][0].mass, Buffer.from(sums.mass.buffer, sums.mass.byteOffset, sums.mass.byteLength).toString('base64'));
  // (so few flops that the eight draws repeat)
  const names = one.flops.map(({ name }) => name);
  const different = new Set(names).size;
  assert.ok(different < names.length);
  const [lines, solved] = [[], []];
  await main(['flops', '--out', out, '--pass', 'reserve'], { log: (line) => lines.push(line), plan: PLAN, population, solveFlop: standIn(() => 0.5, solved) });
  assert.equal(solved.length, different);
  assert.match(lines[0], new RegExp(`^reserve: 8 flops, ${different} to solve$`));
});

/** Every module of the repository a file reads, itself among them, by its imports and by what it starts as a worker. */
function readBy(name, seen = new Set()) {
  if (seen.has(name)) return seen;
  seen.add(name);
  const text = fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  for (const [, from] of text.matchAll(/(?:from|import|new URL\()\s*\(?'(\.{1,2}\/[^']+\.m?js)'/g)) readBy(path.posix.join(path.posix.dirname(name), from), seen);
  return seen;
}
const contentsOf = (names) => createHash('sha256').update(canonicalJson(names.map((name) => [name, createHash('sha256').update(fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')).digest('hex')]))).digest('hex');

test('the digests: every file that makes a number is in the digest of what is kept under it', () => {
  // the flop solves: all of it but what hashes and refuses, and what training/solver reads for its presets and its played hands
  const solve = readBy('tools/eqr-flop-solve.js');
  assert.ok(solve.size > 20 && solve.has('tools/solver-worker-thread.js') && solve.has('training/solver/kernel-hot.js'));
  for (const name of solve) if (!solveSources().includes(name)) assert.match(name, /^(training\/preflop-solver\/(identity|errors|versions)\.js|training\/(ranges|pushfold|data)\/.*|shared\/(?!poker-eval).*)$/, name);
  // all else: everything the tool reads
  const all = readBy('tools/calibrate-eqr.js');
  assert.ok(all.size > 60 && all.has('tools/eqr-flop-sums.js') && all.has('tools/lab-solver-preflop-thread.js'));
  for (const name of [...all, ...solveSources(), 'training/data/allin2-v1.sha256', 'training/data/allin3-v1.sha256']) assert.ok(measureSources().includes(name), name);
  // a digest is of the names and the text of its files, in their order
  assert.equal(solveCode(), contentsOf(solveSources()));
  assert.equal(measureCode(), contentsOf(measureSources()));
  assert.notEqual(digestOf(['shared/poker-eval.js']), digestOf(['shared/preflop-key.js']));
});

test('a solve is named by the code that made it: made by other code it is not read', (t) => {
  const out = folder(t);
  const { task, key } = flopTask({ pot: 300, behind: 1300, ranges: TASK.ranges }, '4s8hJd', 'light');
  assert.equal(task.code, solveCode());
  assert.match(task.code, /^[0-9a-f]{64}$/);
  const other = { ...task, code: 'e'.repeat(64) };
  fs.mkdirSync(path.join(out, 'flops'));
  fs.writeFileSync(path.join(out, 'flops', `${key}.json`), JSON.stringify({ task: other, players: [] }));
  assert.throws(() => readFlop(out, { task, key }), /not a solve of its name/);
});

// ---- the order of the passes ----------------------------------------------------------------------------------------------
test('E13: the passes are solved with the table of the pass before, and the validation is opened for a candidate that does well on its own data and whose ranges stand still', async (t) => {
  const out = folder(t);
  const truth = (p, c) => (p === 0 ? 0.4 : 0.6) + 0.05 * (scatter(c, 5) - 0.5) * (p === 0 ? 1 : -1);
  const file = (pass) => path.join(out, pass, 'table.json');
  const stop = async () => { throw new Error('the preflop solver was started'); };
  const ranges = (pass, table) => main(['ranges', '--out', out, '--pass', pass, ...(table === undefined ? [] : ['--table', table])], { log: quiet, plan: PLAN, population, startPreflop: stop });
  const refused = (promise, why) => assert.rejects(promise, (error) => error.exitCode === 2 && why.test(error.message));
  const STARTED = { message: 'the preflop solver was started' };
  for (const pass of ['p1', 'p2']) { writeRanges(out, pass, PLAN.calibration, { id: 'v1', hash: 'h' }); await run(out, standIn(truth), 'flops', '--pass', pass); await run(out, null, 'sums', '--pass', pass); await run(out, null, 'fit', '--pass', pass); }
  await assert.rejects(ranges('p1'), STARTED);
  await assert.rejects(ranges('p2', file('p1')), STARTED);
  await assert.rejects(ranges('check', file('p2')), STARTED);
  await refused(ranges('p1', 'v2'), /p1 is solved with the table of v1/);
  await refused(ranges('p1', file('p1')), /p1 is solved with the table of v1/);
  await refused(ranges('p2'), /p2 is solved with the table of p1/);
  await refused(ranges('p2', file('p2')), /p2 is solved with the table of p1/);
  await refused(ranges('p3', file('p1')), /p3 is solved with the table of p2/);
  for (const pass of ['check', 'validation', 'reserve']) await refused(ranges(pass, file('p1')), /is solved with the table of p2 or p3/);

  // the check: none yet, of another candidate, and then a range that moved by exactly five points of all hands, or by one combo's millionth more
  const tableOf = () => buildEqrTable(gridDefinition(read(out, 'p2', 'table.json')));
  const { hash } = tableOf();
  for (const pass of ['p3', 'validation']) await assert.rejects(ranges(pass, file('p2')), /ENOENT/, pass);
  const checked = (eqrHash, change = () => {}) => { const rows = read(out, 'p2', 'ranges.json').situations; change(rows); fs.mkdirSync(path.join(out, 'check'), { recursive: true }); fs.writeFileSync(path.join(out, 'check', 'ranges.json'), JSON.stringify({ schema: 1, pass: 'check', plan: PLAN.sha, code: measureCode(), eqr: { id: 'v2-p2', hash: eqrHash }, situations: rows })); };
  checked('another');
  for (const pass of ['p3', 'validation']) await refused(ranges(pass, file('p2')), /not of this candidate/);
  const moved = (more) => (rows) => {
    // (offsuit classes, twelve combos each, take what is wanted off the range of one player; the pairs, six each, the rest)
    let left = 0.05 * 1326e6 + more;
    const row = rows[2].reach[1];
    for (const combos of [12, 6, 4]) for (let c = 0; c < 169; c += 1) if (comboCount(HAND_CLASSES[c]) === combos && left >= combos) { const take = Math.min(row[c], Math.floor(left / combos)); row[c] -= take; left -= take * combos; }
    assert.equal(left, 0);
  };
  checked(hash, moved(4));
  await refused(ranges('validation', file('p2')), /p3 comes first/);
  await assert.rejects(ranges('p3', file('p2')), STARTED);
  checked(hash, moved(0));
  await refused(ranges('p3', file('p2')), /those of p2 stand still/);
  await refused(ranges('reserve', file('p2')), /there is none/);
  assert.equal(fs.existsSync(path.join(out, 'validation', 'opened.json')), false, 'what was refused opened nothing');
  await assert.rejects(ranges('validation', file('p2')), STARTED);

  // opened: gone on with for the same candidate and code, whatever the check says by now; for no other
  const opened = path.join(out, 'validation', 'opened.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(opened, 'utf8')), openedAs(tableOf()));
  assert.equal(openedAs(tableOf()).code, contentsOf(measureSources()));
  checked('another');
  await assert.rejects(ranges('validation', file('p2')), STARTED);
  checked(hash);
  for (const [change, why] of [[{ candidate: 'x' }, /another candidate/], [{ code: 'x' }, /with other code/]]) {
    fs.writeFileSync(opened, JSON.stringify({ ...openedAs(tableOf()), ...change }));
    await refused(ranges('validation', file('p2')), why);
  }
  // the reserve: for a candidate made after the one that was validated
  fs.writeFileSync(path.join(out, 'validation', 'validation.json'), JSON.stringify({ candidate: { release: openedAs(tableOf()).candidate } }));
  await refused(ranges('reserve', file('p2')), /this one was validated/);
  fs.writeFileSync(path.join(out, 'validation', 'validation.json'), JSON.stringify({ candidate: { release: 'an earlier one' } }));
  await assert.rejects(ranges('reserve', file('p2')), STARTED);
  for (const pass of ['validation', 'reserve']) fs.rmSync(path.join(out, pass, 'opened.json'));

  // on its own data the candidate does no better than v1 by enough: the shares are v1's own but for a little
  const measured = path.join(out, 'p2', 'measured.json');
  const [measuredText, tableText, curveText] = ['measured.json', 'table.json', 'curves.json'].map((name) => fs.readFileSync(path.join(out, 'p2', name), 'utf8'));
  const worse = JSON.parse(measuredText);
  for (const one of worse.situations) one.shares = one.shares.map((row, p) => row.map((x) => x + (p === 0 ? 1500 : -1500)));
  const text = `${JSON.stringify(worse)}\n`;
  const table = JSON.parse(tableText);
  table.source.measured = createHash('sha256').update(text).digest('hex');
  fs.writeFileSync(measured, text);
  fs.writeFileSync(file('p2'), JSON.stringify(table));
  checked(buildEqrTable(gridDefinition(table)).hash);
  await refused(ranges('validation', file('p2')), /the validation is not opened/);
  // a table that other code fitted
  const elsewhere = JSON.parse(tableText);
  elsewhere.source.code = 'e'.repeat(64);
  fs.writeFileSync(measured, measuredText);
  fs.writeFileSync(file('p2'), JSON.stringify(elsewhere));
  await assert.rejects(ranges('check', file('p2')), /was fitted by other code/);
  fs.writeFileSync(measured, text);
  // files of another fit
  fs.writeFileSync(file('p2'), tableText);
  await assert.rejects(ranges('check', file('p2')), /are not what v2-p2 was fitted to/);
  fs.writeFileSync(measured, measuredText);
  fs.writeFileSync(path.join(out, 'p2', 'curves.json'), fs.readFileSync(path.join(out, 'p1', 'curves.json'), 'utf8'));
  await assert.rejects(ranges('check', file('p2')), /are not what v2-p2 was fitted to/);
  fs.writeFileSync(path.join(out, 'p2', 'curves.json'), curveText);
  await assert.rejects(ranges('check', file('p2')), STARTED);
});

test('E13: a third pass, from the check that asks for it to the check of what it made: how far the ranges moved stays with it', async (t) => {
  const out = folder(t);
  const plan = { sha: 'a plan of four pots', calibration: [[15, '0l 1k', 'limped/b4'], [25, '0r250 1c', 'raised/b3'], [40, '0r300 1r1050 0c', '3bet/b2'], [100, '0r300 1r1200 0r2760 1c', '4bet/b2']]
    .map(([bb, history, cell]) => at(2, bb, cell, 0, { history })), validation: [], reserve: [] };
  const chance = (more) => (node, i, c) => 1 + ((c * 7 + i * 5 + node.history.length * 3) % 11) + (i === 1 ? more : 0);
  const truth = (p, c) => (p === 0 ? 0.42 : 0.58) + 0.05 * (scatter(c, 5) - 0.5) * (p === 0 ? 1 : -1);
  const file = (pass) => path.join(out, pass, 'table.json');
  const go = (command, pass, { table, more = 0 } = {}) => main([command, '--out', out, '--pass', pass, '--threads', '2', ...(table === undefined ? [] : ['--table', table])], { log: quiet, plan, population, solveFlop: standIn(truth), startPreflop: preflopStandIn(chance(more)) });
  const fitted = async (pass, how) => { for (const command of ['ranges', 'flops', 'sums', 'fit']) await go(command, pass, command === 'ranges' ? how : {}); };
  await fitted('p1');
  await fitted('p2', { table: file('p1') });
  assert.equal(Object.hasOwn(read(out, 'p2', 'ranges.json'), 'moved'), false);
  await go('ranges', 'check', { table: file('p2'), more: 9 });
  await fitted('p3', { table: file('p2'), more: 9 });
  // by hand: the widest of what each player's range takes in and gives up, in combos times millionths
  const [before, after] = ['p2', 'check'].map((pass) => read(out, pass, 'ranges.json').situations);
  const wide = (row) => row.reduce((sum, x, c) => sum + x * comboCount(HAND_CLASSES[c]), 0);
  const most = Math.max(...before.flatMap((one, s) => [0, 1].map((p) => Math.abs(wide(one.reach[p]) - wide(after[s].reach[p])))));
  assert.ok(most > 0.05 * 1326e6);
  assert.equal(read(out, 'p3', 'ranges.json').moved, most);
  // its own check takes the place of the one before, which is still told
  await go('ranges', 'check', { table: file('p3'), more: 9 });
  assert.notEqual(read(out, 'check', 'ranges.json').eqr.hash, buildEqrTable(gridDefinition(read(out, 'p2', 'table.json'))).hash);
  assert.equal(read(out, 'p3', 'ranges.json').moved, most);
  await assert.rejects(go('ranges', 'p3', { table: file('p2') }), /the check is not of this candidate/);
});

test('two situations on another tree: four flops of each, and how far the shares move', async (t) => {
  const out = folder(t);
  const plan = { ...PLAN, calibration: ['limped/b4', 'raised/b3', '3bet/b2', '4bet/b2'].flatMap((cell) => [at(2, 25, cell, 0), at(6, 25, cell, 1)]) };
  POTS['3bet/b2'] = [2, 2, 1500, 3000];
  writeRanges(out, 'p2', plan.calibration, { id: 'v1', hash: 'h' });
  const trees = [];
  // (the standard tree gives the first player more, by the class and by the flop)
  const more = (c, flop) => 0.02 + 0.03 * (scatter(c, 8) - 0.5) + 0.01 * (flop.charCodeAt(0) % 3);
  const solver = async (one) => { trees.push(one.task.tree.bet.length); return standIn((p, c, flop) => 0.5 + (p === 0 ? 1 : -1) * (one.task.tree.bet.length > 1 ? more(c, flop) : 0))(one); };
  await main(['trees', '--out', out, '--pass', 'p2'], { log: quiet, plan, population, solveFlop: solver });
  assert.deepEqual([trees.filter((n) => n === 1).length, trees.filter((n) => n > 1).length], [8, 8]);
  const { situations } = read(out, 'p2', 'trees.json');
  assert.deepEqual(situations.map(({ cell, flops }) => [cell, flops.length]), [['4bet/b2', 4], ['3bet/b2', 4]]);
  // by hand: a class moves by the mean of what it gains on the four flops, each by what its hands meet there and by what the flop stands for
  const written = read(out, 'p2', 'ranges.json').situations;
  for (const { name, cell, flops, squared, first } of situations) {
    const one = written.find((row) => row.name === name && row.cell === cell);
    assert.deepEqual(flops, one.flops.filter(({ k }) => k % 2 === 0).map((flop) => flop.name));
    const deals = [new Array(169).fill(0), new Array(169).fill(0)];
    let all = 0;
    for (let a = 0; a < 169; a += 1) for (let b = 0; b < 169; b += 1) { const w = PAIR.pairW[a * 169 + b] * one.reach[0][a] * one.reach[1][b]; deals[0][a] += w; deals[1][b] += w; all += w; }
    let sum = 0;
    let range = 0;
    for (const p of [0, 1]) {
      const [gain, met] = [new Array(169).fill(0), new Array(169).fill(0)];
      for (const flop of flops) {
        const stands = flopClasses().find((row) => row.name === flop).count;
        facingOf(canonicalFlop([0, 2, 4].map((i) => cardInt(flop.slice(i, i + 2)))), one.ranges[1 - p]).forEach((w, h) => { if (w > 0) { gain[handClass(h)] += stands * w * more(handClass(h), flop); met[handClass(h)] += stands * w; } });
      }
      gain.forEach((x, c) => { const d = x / met[c]; sum += (deals[p][c] / all / 2) * d * d; if (p === 0) range += (deals[0][c] / all) * d; });
    }
    assert.ok(Math.abs(squared - sum * UNIT) <= 1 && Math.abs(first - range * UNIT) <= 1, `${name}: ${squared} ${sum * UNIT}, ${first} ${range * UNIT}`);
  }
});

test('the command line says what it does not take', async () => {
  for (const argv of [['flops', '--pass', 'p1'], ['flops', '--out', 'here', '--pass', 'p1'], ['flops', '--out', '/x', '--pass', 'p9'], ['dance', '--out', '/x', '--pass', 'p1'], ['fit', '--out', '/x', '--pass', 'validation'], ['flops', '--out', '/x', '--pass', 'p1', '--tree', 'light'], ['flops', '--colour', 'red']]) {
    await assert.rejects(async () => main(argv, { log: quiet, plan: PLAN, population }), (error) => error.exitCode === 2, argv.join(' '));
  }
});
