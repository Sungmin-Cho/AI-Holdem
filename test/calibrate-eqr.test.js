// #498 PR-C2 (DESIGN §14.3.6, §14.3.7, §14.3.10 E13): the calibration's runs from end to end, on flops nobody solved — a stand-in gives every
// hand its share, so what the table and the verdict are made from is known. No solver, no table of three seats, a dozen flops.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { CALIBRATION_FLOPS, FOURBET, HANDED, RULED, decisionOf, drawnByValidation, effectsOf, flopsOf, fourbetOf, loadPlan, main, measureCode, measureSources, readFlop, releaseHash, reportOf, situationName, taskBy, verdictOf } from '../tools/calibrate-eqr.js';
import { FLOP_STOP, digestOf, flopTask, solveCode, solveFlop, solveSources } from '../tools/eqr-flop-solve.js';
import { everyFlop } from '../tools/eqr-flop-sums.js';
import { HANDS, canonicalFlop, centred, drawnShares, equitiesOf, facingOf, flopClasses, flopPopulation, handClass, handIndex, solveRange, strengthOf } from '../training/preflop-solver/eqr-measure.js';
import { UNIT } from '../training/preflop-solver/eqr-verdict.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { lazyTree } from '../training/solver/kernel-tree.js';
import { PRODUCT_EQR, buildEqrTable, offsetDefinition, realization } from '../training/preflop-solver/eqr.js';
import { endOfHistory } from '../training/preflop-solver/eqr-forms.js';
import { OFFSET_FORMS, offsetsOf } from '../training/preflop-solver/eqr-offset.js';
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

const LINES = { 2: { limped: '0l 1k', raised: '0r250 1c', '3bet': '0r250 1r750 0c', '4bet': '0r250 1r750 0r1900 1c' }, 4: { raised: '0r250 1f 2f 3c' },
  6: { limped: '0f 1f 2f 3f 4l 5k', raised: '0f 1f 2f 3r250 4f 5c', '3bet': '0f 1f 2f 3r250 4r1100 5f 3c', '4bet': '0f 1f 2r230 3r700 4f 5f 2r2000 3c' } };
const at = (seats, bb, cell, index, extra = {}) => ({ seats, bb, ante: 100, history: LINES[seats][cell.split('/')[0]], cell, group: seats === 2 ? '2IP' : '3IP', why: 'most reached', index, boards: 8, ...extra });
const PLAN = Object.freeze({
  sha: 'a plan of the test',
  // (two of raised/b3 and 3IP: a validation's situation of both is read by the first's curve)
  calibration: [...['limped/b4', 'raised/b3', '3bet/b3', '4bet/b2'].flatMap((cell) => [at(2, 25, cell, 0), at(6, 25, cell, 1, { boards: 4 })]), at(6, 40, 'raised/b3', 3, { boards: 4 })],
  validation: [at(2, 30, 'raised/b3', 0, { group: '3IP' }), at(4, 30, 'raised/b3', 1, { group: '2OOP' })], // (a group the calibration has in the cell, though not first; one it has not)
  reserve: [at(2, 50, 'raised/b3', 0)],
  fourbet: [at(2, 80, '4bet/b2', 0), at(6, 80, '4bet/b2', 1, { group: '3OOP' })],
});
const POTS = { 'limped/b4': [0, 4, 300, 1500], 'raised/b3': [1, 3, 600, 1800], '3bet/b2': [2, 2, 1500, 3000], '3bet/b3': [2, 3, 1500, 4500], '4bet/b2': [3, 2, 3000, 5000] };
const OLD = 'd'.repeat(64); // (the code that solved the second pass)
/** The ranges of a pass, as `ranges` would have written them. */
function writeRanges(out, pass, situations, eqr, code = measureCode(), plan = PLAN) {
  const rows = situations.map((one, s) => {
    const [potType, band, pot, behind] = POTS[one.cell];
    const reach = [0, 1].map((p) => Array.from({ length: 169 }, (_, c) => (scatter(c, p, s, pass.length) < 0.3 ? 0 : Math.round(scatter(c, p, s) * 1e6))));
    return { name: situationName(one), ...one, potType, band, pot, behind, reach, ranges: reach.map((row) => solveRange(row.map((x) => x / 1e6))), flops: flopsOf(one, pass, { population, used: drawnByValidation(plan, population) }) };
  });
  fs.mkdirSync(path.join(out, pass), { recursive: true });
  fs.writeFileSync(path.join(out, pass, 'ranges.json'), JSON.stringify({ schema: 1, pass, plan: plan.sha, code, eqr, situations: rows }));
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
const read = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const digest = (...parts) => createHash('sha256').update(fs.readFileSync(path.join(...parts))).digest('hex');
const GOES_ON = { taken: 'O2', proceed: true, why: [], conditions: [true, true, true, true], forms: { O2: { score: 0.5 } } };
/** The sums of every flop, once for the same ranges and flops: they are the most of what these tests take. */
const added = new Map();
const addUp = (given, threads) => { const key = createHash('sha256').update(JSON.stringify(given)).digest('hex'); if (!added.has(key)) added.set(key, everyFlop(given, threads)); return added.get(key); };
/**
 * A measurement: `from`, what the older tool left (the second pass's ranges and its flop solves under that code's names), and `go`, a command on `out`.
 * `asked`: what `decide` was given each time it was asked. `opening`: where the opening record of this copy of the code would be.
 */
function measurement(t, truth, { plan = PLAN, decision = GOES_ON, ruled = null } = {}) {
  const [out, from] = [folder(t), folder(t)];
  const situations = writeRanges(from, 'p2', plan.calibration, { id: 'v2-p1', hash: 'h' }, 'the older code', plan);
  const old = [];
  const store = async () => {
    fs.mkdirSync(path.join(from, 'flops'));
    for (const situation of situations) for (const { name } of situation.flops) {
      const { task, key } = taskBy(OLD, situation, name);
      const { players, ...how } = await standIn(truth)({ task });
      const text = (values) => Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString('base64');
      fs.writeFileSync(path.join(from, 'flops', `${key}.json`), JSON.stringify({ task, ...how, threads: 4, ms: 1, players: players.map(({ facing, share }) => ({ facing: text(facing), share: text(share) })) }));
      old.push(key);
    }
  };
  const asked = [];
  const seams = { log: quiet, plan, population, handed: { ranges: digest(from, 'p2', 'ranges.json'), solves: OLD }, opening: path.join(from, 'opening.json'), ruled, solveFlop: standIn(truth),
    addUp, decide: (given) => { asked.push(given); return decision; }, startPreflop: async () => { throw new Error('the preflop solver was started'); } };
  const go = (command, pass = null, more = {}, ...argv) => main([command, '--out', out, ...(pass === null ? [] : ['--pass', pass]), '--threads', '1', ...argv], { ...seams, ...more });
  const take = async () => { if (old.length === 0) await store(); await go('take', null, {}, '--from', from); };
  const table = (pass) => buildEqrTable(offsetDefinition(read(out, pass, 'table.json')));
  /** A pass solved with another's table: its ranges are written, the rest is the tool's. */
  const fitted = async (pass, by, more = {}) => { if (pass !== 'p2') { writeRanges(out, pass, plan.calibration, { id: `v2-${by}`, hash: table(by).hash }, measureCode(), plan); await go('flops', pass, more); } await go('sums', pass); await go('fit', pass); };
  const second = async () => { await take(); await go('sums', 'p2'); await go('forms'); await go('fit', 'p2'); };
  /** The check of a pass's table: the ranges it was fitted to, or changed. */
  const checked = (pass, change = () => {}, hash = table(pass).hash) => { const { situations: rows } = read(out, pass, 'ranges.json'); change(rows); fs.mkdirSync(path.join(out, 'check'), { recursive: true }); fs.writeFileSync(path.join(out, 'check', 'ranges.json'), JSON.stringify({ schema: 1, pass: 'check', plan: plan.sha, code: measureCode(), eqr: { id: `v2-${pass}`, hash }, situations: rows })); };
  const commit = (pass = 'validation') => fs.copyFileSync(path.join(out, `opening-${pass}.json`), seams.opening);
  return { out, from, old, situations, go, take, store, table, fitted, second, checked, commit, asked, seams };
}
const BESIDE = [['7sThJd', '4s9hAd'], ['6s8hTh', '2s2h7s']];
const STARTED = { message: 'the preflop solver was started' };
const refused = (promise, why) => assert.rejects(promise, (error) => { assert.match(error.message, why); assert.equal(error.exitCode, 2, error.stack); return true; });
/** Every file of a folder and what is in it. */
const contents = (dir) => fs.readdirSync(dir, { recursive: true }).filter((name) => fs.statSync(path.join(dir, name)).isFile()).sort().map((name) => `${name} ${digest(dir, name)}`);

test('the frozen plan: its hash, its situations, and the flops each is solved on', () => {
  const plan = loadPlan();
  assert.equal(plan.sha, '001f2ac651f9ceec33201ba72f84c7991b89a69602b5311a0f49480f7b573c0c');
  assert.deepEqual([plan.calibration.length, plan.validation.length, plan.reserve.length], [39, 24, 24]);
  const games = (list) => new Set(list.map(({ seats, bb, ante }) => `${seats}|${bb}|${ante}`));
  const [c, v, r] = [plan.calibration, plan.validation, plan.reserve].map(games);
  assert.ok([...v].every((game) => !c.has(game)) && [...r].every((game) => !c.has(game) && !v.has(game)), 'no game is in two of the lists');
  assert.ok([...plan.calibration, ...plan.validation, ...plan.reserve].every(({ seats }) => seats !== 3));
  // a calibration cell with three situations or more: every other flop from the situation's own on
  const cell = plan.calibration.filter((one) => one.cell === 'raised/b4');
  assert.deepEqual(cell.map(({ group, why }) => `${group} ${why}`), ['3IP most reached', '3IP narrow', '2IP most reached', '2OOP most reached']);
  assert.deepEqual(cell.map((one) => flopsOf(one, 'p2').map(({ name }) => LISTED.indexOf(name))), [[0, 2, 4, 6], [1, 3, 5, 7], [2, 4, 6, 0], [3, 5, 7, 1]]);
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
  // The two four-bet pots: of the ends that were reached often enough in the validation's games on v1 (four, of one game), of each side of the last raiser the
  // one with the smallest digest of its name; and the first and the last flop each is drawn.
  const least = (list) => [...list].sort((x, y) => { const [a, b] = [x, y].map((history) => createHash('sha256').update(`eqr-v2|fourbet|4|80|100|${history}`).digest('hex')); return a < b ? -1 : 1; })[0];
  assert.deepEqual(FOURBET.map(({ history }) => history), [least(['0r230 1f 2r920 3r2116 0f 2c', '0f 1r230 2r920 3r2116 1f 2c']), least(['0r230 1r690 2r1587 3f 0f 1c', '0r230 1r690 2f 3f 0r1587 1c'])]);
  assert.deepEqual(FOURBET.map(({ history, seats }) => endOfHistory(history, seats).side), [1, -1]);
  assert.deepEqual(FOURBET.map(({ cell, group, boards }) => [cell, group, boards]), [['4bet/b2', '3IP', 8], ['4bet/b2', '3OOP', 8]]);
  assert.ok(FOURBET.every((one) => !games([one]).has('4|100|100') && v.has(`${one.seats}|${one.bb}|${one.ante}`)), 'a game the validation solves');
  const beside = FOURBET.map((one) => flopsOf(one, 'fourbet').map(({ name }) => name));
  assert.deepEqual(beside.map((names) => [names[0], names[7]]), BESIDE);
  assert.ok(beside.flat().every((name) => !LISTED.includes(name)));
});

test('E13: from solved flops to the table and the verdict; what the validation measures reaches neither the table nor another draw', async (t) => {
  // Out of position every class takes 0.4 of the pot, in position 0.6 (with a little of each class's own), so v1 is wrong and a table can be right.
  const truth = (p, c) => (p === 0 ? 0.4 : 0.6) + 0.05 * (scatter(c, 5) - 0.5) * (p === 0 ? 1 : -1);
  const { out, go, second, fitted, checked, commit, table: tableOf } = measurement(t, truth);
  await second();
  await fitted('p3', 'p2');
  const tableText = fs.readFileSync(path.join(out, 'p3', 'table.json'), 'utf8');
  const table = tableOf('p3');
  assert.deepEqual(table.effects.map(({ name }) => name), OFFSET_FORMS.O2);
  // what it was made from is part of it
  const { source } = table.definition;
  assert.deepEqual([source.measured, source.curves, source.chosen, source.code, source.pass, source.form], [digest(out, 'p3', 'measured.json'), digest(out, 'p3', 'curves.json'), digest(out, 'p2', 'form.json'), measureCode(), 'p3', 'O2']);
  const measured = read(out, 'p3', 'measured.json');
  const calibration = read(out, 'p3', 'ranges.json').situations;
  assert.ok(measured.situations.every((one, s) => JSON.stringify(one.ranges) === JSON.stringify(calibration[s].ranges.map((row) => row.map((x) => Math.round(x * 1e4))))), 'the ranges the flops were solved with');
  assert.ok(measured.situations.every((one, s) => one.name === calibration[s].name && one.shares[0].every((x, c) => Math.abs(x / 1e4 - truth(0, c)) < 0.02)));
  assert.deepEqual(effectsOf('O2', measured.situations), table.definition.effects, 'the table is made again from what is kept');

  // The validation, on another truth: a table that had seen it would be another table.
  const other = (p, c, flop) => truth(p, c) + (p === 0 ? 0.01 : -0.01) * (1 + scatter(LISTED.length, flop.charCodeAt(0), flop.charCodeAt(2)));
  checked('p3');
  await go('open', 'validation');
  commit();
  writeRanges(out, 'validation', PLAN.validation, { id: table.id, hash: table.hash });
  await go('flops', 'validation', { solveFlop: standIn(other) });
  await go('sums', 'validation');
  const file = path.join(out, 'p3', 'table.json');
  await go('verdict', 'validation');
  const stored = read(out, 'validation', 'validation.json');
  assert.equal(fs.readFileSync(file, 'utf8'), tableText);
  // Each draw is read by the candidate's curve of the same cell and group, or by the first of the cell: worked out again here, and by no other curve is it the same.
  const { curves } = read(out, 'p3', 'curves.json');
  assert.deepEqual([2, 3, 8].map((k) => `${curves[k].cell} ${curves[k].group}`), ['raised/b3 2IP', 'raised/b3 3IP', 'raised/b3 3IP']);
  const written = read(out, 'validation', 'ranges.json').situations;
  const added_ = read(out, 'validation', 'sums.json');
  const numbers = (text) => { const raw = Buffer.from(text, 'base64'); return new Float64Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)); };
  const drawOf = (s, k, at_) => {
    const one = written[s];
    const sums = added_.sums[s].map(({ mass, terms }) => ({ mass: numbers(mass), terms: numbers(terms) }));
    const { name } = one.flops[k];
    const cards = canonicalFlop([0, 2, 4].map((i) => cardInt(name.slice(i, i + 2))));
    const { players } = readFlop(out, flopTask(one, name, 'light'));
    const equities = equitiesOf(cards, [one.ranges[1], one.ranges[0]]);
    const { count } = flopClasses().find((flop) => flop.name === name);
    return centred([0, 1].map((p) => drawnShares(sums[p], added_.total, { count, ...players[p], strength: strengthOf(cards), equity: equities[p] }, curves[at_].curves[p])), one.ranges, sums).shares.map((row) => Array.from(row, (x) => Math.round(x * 1e6)));
  };
  for (const [s, right] of [[0, 3], [1, 2]]) for (let at_ = 0; at_ < curves.length; at_ += 1) (at_ === right ? assert.deepEqual : assert.notDeepEqual)(stored.situations[s].draws[0], drawOf(s, 0, at_), `situation ${s} by curve ${at_}`);
  assert.deepEqual(stored.candidate, { id: 'v2-p3', hash: table.hash, release: releaseHash(table) });
  assert.ok(stored.situations.every(({ draws }) => draws.flat(2).some((x) => x % 100 !== 0)), 'the draws are kept to the millionth: a verdict turns on less than a ten-thousandth');
  assert.ok(stored.verdict.v1.squared > stored.verdict.candidate.squared);
  const again_ = (changed, by = table) => verdictOf(changed, by, PLAN, { population });
  assert.deepEqual(again_(stored), stored.verdict, 'the verdict is of the whole numbers that are kept');
  // the same table once it is the product's v2: the same verdict; one number of it changed: none
  const product = buildEqrTable(offsetDefinition({ ...JSON.parse(tableText), id: 'v2' }));
  assert.notEqual(product.hash, table.hash);
  assert.equal(product.hash, stored.candidate.release);
  assert.deepEqual(again_(stored, product), stored.verdict);
  const bent = JSON.parse(tableText);
  bent.effects[0].oop[0] += 1;
  assert.throws(() => again_(stored, buildEqrTable(offsetDefinition({ ...bent, id: 'v2' }))), /another table/);
  // of the plan, and of its draws: another plan, a flop that was not drawn, two draws the other way round, one draw fewer
  const change = (make) => { const copy = structuredClone(stored); make(copy.situations[0], copy); return copy; };
  for (const make of [(one, file) => { file.plan = 'another'; }, (one) => { one.flops[2] = LISTED[0]; }, (one) => { one.flops = [...one.flops].reverse(); }, (one) => { one.draws.pop(); }, (one) => { one.band = 4; }, (one, file) => { file.situations.reverse(); }, (one) => { one.history = '0l 1r250 0c'; }, (one) => { one.seats = 4; }, (one) => { one.group = '2IP'; }, (one) => { one.cell = 'raised/b4'; }]) assert.throws(() => again_(change(make)), /not of this plan|not the planned situation/, String(make));
  assert.ok(stored.situations.some(({ flops }) => new Set(flops).size < flops.length), 'a flop drawn twice counts twice');

  // One draw of one situation changed: that draw's estimate changes, and nothing else of what was estimated.
  const ranges = read(out, 'validation', 'ranges.json');
  const { key } = flopTask(ranges.situations[1], ranges.situations[1].flops[3].name, 'light');
  const same = ranges.situations[1].flops.filter(({ name }) => name === ranges.situations[1].flops[3].name).map(({ k }) => k);
  const target = path.join(out, 'flops', `${key}.json`);
  const kept = fs.readFileSync(target, 'utf8');
  fs.rmSync(target);
  await go('flops', 'validation', { solveFlop: async (one) => ({ ...await standIn((p) => (p === 0 ? 0.3 : 0.7))(one), iterations: 100, gap: 0.012 }) });
  assert.notEqual(fs.readFileSync(target, 'utf8'), kept);
  await go('verdict', 'validation');
  const again = read(out, 'validation', 'validation.json');
  assert.equal(again.report.over, same.length, 'a solve that stopped above its gap is counted, a draw at a time');
  again.situations.forEach((one, s) => one.draws.forEach((draw, k) => assert.equal(JSON.stringify(draw) === JSON.stringify(stored.situations[s].draws[k]), !(s === 1 && same.includes(k)), `situation ${s}, draw ${k}`)));
  assert.equal(fs.readFileSync(file, 'utf8'), tableText);

  // Four seats are said as the solver would say them, seats apart (each class of the other range by its combos alone); two seats by real
  // deals. By hand, from the table's own corrections. (In both the one that acts first is the higher seat, and the raiser acts last.)
  const byHand = (one, seatsApart) => {
    const ranges_ = one.ranges.map((row) => row.map((x) => x / 1e4));
    const [down, up] = offsetsOf(table, { potType: one.potType, band: one.band, side: 1, seats: one.seats });
    const share = (a, b) => PAIR.pairE[a * 169 + b] + down[a] - up[b];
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
  assert.ok(report.situations.every(({ withoutFloor, gaveUp, widest }, s) => withoutFloor.candidate.squared !== rows[s] && gaveUp === 0 && stored.situations[s].flops[widest.k] === widest.flop));
  assert.deepEqual(reportOf(stored, product, stored.verdict), report);
  assert.deepEqual([report.over, stored.situations.map(({ over }) => over), measured.situations.every(({ over }) => over === 0)], [0, [0, 0], true]);

  // Ranges that another table was solved with are not judged by, and a draw that is missing makes no verdict.
  fs.writeFileSync(path.join(out, 'validation', 'ranges.json'), JSON.stringify({ ...ranges, eqr: { id: 'v2-p3', hash: 'another' } }));
  const more = [];
  for (const command of ['flops', 'sums', 'verdict']) await assert.rejects(go(command, 'validation', { solveFlop: standIn(other, more), addUp: async () => { more.push(command); } }), /the ranges of validation were not solved with v2-p3 as it is/, command);
  assert.deepEqual(more, [], 'nothing was solved or added up for them');
  fs.writeFileSync(path.join(out, 'validation', 'ranges.json'), JSON.stringify(ranges));
  fs.rmSync(target);
  await assert.rejects(go('verdict', 'validation'), /is not solved yet/);
});

test('the prediction v1 is judged by is what the product pays: its own rows, real cards for two seats and seats apart for more', () => {
  // (of the whole numbers a validation keeps: errors against shares of 0 are the predictions squared)
  const v1 = PRODUCT_EQR.v1();
  const ONE = Array.from({ length: 169 }, () => 1e4);
  for (const [seats, cell] of [[2, 'raised/b3'], [6, '3bet/b3']]) {
    const [potType, band, pot, behind] = POTS[cell];
    const none = [0, 1].map(() => new Array(169).fill(0));
    const one = { name: 'x', cell, group: '', why: '', seats, bb: 25, ante: 100, history: LINES[seats][cell.split('/')[0]], potType, band, pot, behind, reach: [ONE, ONE].map((row) => row.map((x) => x * 100)), ranges: [ONE, ONE], flops: ['a', 'b'], over: 0, moved: [0, 0], draws: [none, none] };
    const report = reportOf({ situations: [one] }, v1, { rows: [{ v1: 0, candidate: 0, se: { v1: 0, candidate: 0 }, bias: 0, biasV1: 0 }] });
    let [squared, all] = [0, 0];
    const taken = [0, 1].map(() => new Array(169).fill(0));
    const met = [0, 1].map(() => new Array(169).fill(0));
    const dealt = [0, 1].map(() => new Array(169).fill(0));
    for (let a = 0; a < 169; a += 1) for (let b = 0; b < 169; b += 1) {
      const e = PAIR.pairE[a * 169 + b];
      const [ra, rb] = [realization(v1, 2, potType, band, 0, a), realization(v1, 2, potType, band, 2, b)];
      const x = (e * ra) / (e * ra + (1 - e) * rb);
      const w = seats === 2 ? PAIR.pairW[a * 169 + b] : comboCount(HAND_CLASSES[a]) * comboCount(HAND_CLASSES[b]);
      taken[0][a] += w * x; met[0][a] += w; taken[1][b] += w * (1 - x); met[1][b] += w;
      const deal = PAIR.pairW[a * 169 + b];
      dealt[0][a] += deal; dealt[1][b] += deal; all += deal;
    }
    for (const p of [0, 1]) for (let c = 0; c < 169; c += 1) squared += (dealt[p][c] / all / 2) * (taken[p][c] / met[p][c]) ** 2;
    assert.ok(Math.abs(report.situations[0].withoutFloor.v1.squared - squared * UNIT) <= 1, `${seats}: ${report.situations[0].withoutFloor.v1.squared} ${squared * UNIT}`);
  }
});

test('E13: stopped and gone on with is the same table; a file half written, or of other ranges, is not read', async (t) => {
  const truth = (p, c) => (p === 0 ? 0.45 : 0.55) + 0.02 * (scatter(c, 9) - 0.5);
  const [one_, two_] = [measurement(t, truth), measurement(t, truth)];
  const [whole, parts] = [one_.out, two_.out];
  for (const { second } of [one_, two_]) await second();
  assert.equal(fs.readFileSync(path.join(parts, 'p2', 'form.json'), 'utf8'), fs.readFileSync(path.join(whole, 'p2', 'form.json'), 'utf8'));
  for (const { out, table } of [one_, two_]) writeRanges(out, 'p3', PLAN.calibration, { id: 'v2-p2', hash: table('p2').hash });
  await one_.go('flops', 'p3');
  const before_ = fs.readdirSync(path.join(parts, 'flops'));
  assert.equal(before_.length, 52);
  // no second to spare: nothing is started; then a solve that fails after three; then the rest
  const none = [];
  assert.equal(await two_.go('flops', 'p3', { solveFlop: standIn(truth, none) }, '--seconds', '1'), 52);
  assert.equal(none.length, 0);
  let left = 3;
  await assert.rejects(two_.go('flops', 'p3', { solveFlop: async (one) => { if (left === 0) throw new Error('the machine went to sleep'); left -= 1; return standIn(truth)(one); } }), /went to sleep/);
  const solved = fs.readdirSync(path.join(parts, 'flops')).filter((name) => !before_.includes(name));
  assert.equal(solved.length, 3);
  // (what a stop left beside a name is no solve of it)
  fs.renameSync(path.join(parts, 'flops', solved[0]), path.join(parts, 'flops', `${solved[0]}.1234.tmp`));
  const rest = [];
  await two_.go('flops', 'p3', { solveFlop: standIn(truth, rest) });
  assert.equal(rest.length, 50);
  for (const { go } of [one_, two_]) { await go('sums', 'p3'); await go('fit', 'p3'); }
  assert.equal(fs.readFileSync(path.join(parts, 'p3', 'table.json'), 'utf8'), fs.readFileSync(path.join(whole, 'p3', 'table.json'), 'utf8'));

  // other ranges for the same histories and flops: other solves, and sums that are refused
  const ranges = read(parts, 'p3', 'ranges.json');
  const before = flopTask(ranges.situations[0], ranges.situations[0].flops[0].name, 'light');
  ranges.situations[0].ranges[0][5] = ranges.situations[0].ranges[0][5] === 1 ? 0.5 : 1;
  fs.writeFileSync(path.join(parts, 'p3', 'ranges.json'), JSON.stringify(ranges));
  const after = flopTask(ranges.situations[0], ranges.situations[0].flops[0].name, 'light');
  assert.notEqual(after.key, before.key);
  assert.equal(readFlop(parts, after), null);
  await assert.rejects(two_.go('fit', 'p3'), /the sums are not of these ranges/);
  // sums made by other code of the estimate: their key says so
  const sums = read(whole, 'p3', 'sums.json');
  assert.equal(sums.key, createHash('sha256').update(canonicalJson({ code: contentsOf(measureSources()), ranges: read(whole, 'p3', 'ranges.json').situations.map((one) => one.ranges), without: [] })).digest('hex'));
  fs.writeFileSync(path.join(whole, 'p3', 'sums.json'), JSON.stringify({ ...sums, key: 'f'.repeat(64) }));
  await assert.rejects(one_.go('fit', 'p3'), /or were made by other code/);
  // a file under a name that is not of what it holds
  fs.copyFileSync(path.join(parts, 'flops', `${before.key}.json`), path.join(parts, 'flops', `${after.key}.json`));
  assert.throws(() => readFlop(parts, after), /not a solve of its name/);
  // ranges made by other code: neither solved with, nor added up, nor fitted to; and a table that other code fitted
  const others = JSON.stringify({ ...read(parts, 'p3', 'ranges.json'), code: 'e'.repeat(64) });
  fs.writeFileSync(path.join(parts, 'p3', 'ranges.json'), others);
  const asked = [];
  for (const command of ['flops', 'sums', 'fit']) await assert.rejects(two_.go(command, 'p3', { solveFlop: standIn(truth, asked) }), /the ranges of p3 were made by other code/, command);
  assert.equal(asked.length, 0);
  assert.equal(read(whole, 'p3', 'table.json').source.code, measureCode());
  // ranges another table was solved with: of a pass of the calibration too
  fs.writeFileSync(path.join(parts, 'p3', 'ranges.json'), JSON.stringify({ ...ranges, eqr: { id: 'v2-p2', hash: 'another' } }));
  for (const command of ['flops', 'sums', 'fit']) await assert.rejects(two_.go(command, 'p3', { solveFlop: standIn(truth, asked) }), /the ranges of p3 were not solved with v2-p2 as it is/, command);
  assert.equal(asked.length, 0);
  // ranges of another plan
  fs.writeFileSync(path.join(parts, 'p3', 'ranges.json'), JSON.stringify({ ...ranges, plan: 'another' }));
  await assert.rejects(two_.go('flops', 'p3'), /not of this plan/);
});

// ---- the adapters ---------------------------------------------------------------------------------------------------------
/** A preflop solver that has solved nothing: every action of every class has the probability `chance(node, action, class)` before they are made to add up. */
const preflopStandIn = (chance, { confirmed = true, converged = true, seen = [] } = {}) => async ({ spec, tables }) => {
  const tree = buildTree(spec, tables);
  const strategy = new Float64Array(tree.edges * 169);
  for (const node of tree.nodes) for (let c = 0; c < 169; c += 1) {
    const all = node.actions.map((_, i) => chance(node, i, c));
    const total = all.reduce((a, b) => a + b, 0);
    all.forEach((x, i) => { strategy[(node.edge0 + i) * 169 + c] = x / total; });
  }
  seen.push(spec);
  return { step: async () => ({ done: true }), close: async () => ({ confirmed }), result: async () => ({ converged, iterations: 25, hashes: { model: { classes: 169 } }, nodes: tree.nodes.map(({ seat, history, actions }) => ({ seat, history, actions: [...actions] })), strategy }) };
};
const DUEL = Object.freeze({ sha: 'a plan of two seats', calibration: [{ seats: 2, bb: 25, ante: 100, history: '0r250 1c', cell: 'raised/b3', group: '2IP', why: 'most reached', index: 0, boards: 8 }, { seats: 2, bb: 15, ante: 100, history: '0l 1k', cell: 'limped/b4', group: '2', why: 'most reached', index: 0, boards: 8 }], validation: [], reserve: [] });

test('E13: from a preflop result to the ranges of its flop solves: who acts first, each class\'s own way there, rounded once; a solver not seen to end starts nothing', async (t) => {
  const { out, second, table, go: command } = measurement(t, (p, c) => (p === 0 ? 0.42 : 0.58) + 0.02 * (scatter(c, 3) - 0.5), { plan: DUEL });
  await second();
  // (of 25BB the small blind raises, the big blind calls: the big blind acts first on the flop)
  const chance = (node, i, c) => 1 + ((c * 7 + i * 5 + node.history.length * 3) % 11);
  const seen = [];
  const go = (extra = {}) => command('ranges', 'p3', { startPreflop: preflopStandIn(chance, { seen }), ...extra });
  await go();
  assert.deepEqual(seen.map(({ stacks, ante, eqr: by }) => [stacks[0], stacks[1], ante, by.hash]), [[2500, 2500, 100, table('p2').hash], [1500, 1500, 100, table('p2').hash]]);
  const { situations, eqr } = read(out, 'p3', 'ranges.json');
  assert.deepEqual(eqr, { id: 'v2-p2', hash: table('p2').hash });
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
  const close = read(out, 'p3', 'ranges.json').situations[0];
  assert.deepEqual([close.reach[0][5], close.ranges[0][5]], [3450, 0.0034]);
  await assert.rejects(go({ startPreflop: preflopStandIn(chance, { confirmed: false }) }), /was not seen to end/);
  const before = contents(out);
  await assert.rejects(go({ startPreflop: preflopStandIn(chance, { converged: false }) }), /did not reach its target/);
  assert.deepEqual(contents(out), before);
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

test('E13: the validation is added up over the flops the calibration did not take, and a flop drawn twice is solved once; so is the reserve, without those of the validation, to its verdict', async (t) => {
  // (the plan of the repository names no four-bet pots: the tool's own are measured)
  const { fourbet: _none, ...plan } = PLAN;
  const { out, from, go, second, fitted, checked, commit, table } = measurement(t, (p) => (p === 0 ? 0.42 : 0.58), { plan });
  await second();
  await fitted('p3', 'p2');
  checked('p3');
  await go('open', 'validation');
  commit();
  assert.deepEqual(read(out, 'opening-validation.json').fourbet.map(({ situation }) => situation), FOURBET.map(situationName));
  // (their game is one of four seats: as far as its solve, or the table of three-seat all-ins this machine may not have)
  await assert.rejects(go('ranges', 'fourbet'), (error) => { assert.ok(error.message === STARTED.message || error.constructor.name === 'PushFoldLabError', error.stack); return true; });
  const { hash } = table('p3');
  const validation = writeRanges(out, 'validation', PLAN.validation, { id: 'v2-p3', hash });
  await go('sums', 'validation');
  assert.equal(read(out, 'validation', 'sums.json').total, population(LISTED).total);
  // (the reserve's own opening: of another candidate than was validated)
  await refused(go('open', 'reserve'), /there is none/);
  fs.writeFileSync(path.join(out, 'validation', 'validation.json'), JSON.stringify({ candidate: { release: releaseHash(table('p3')) } }));
  await refused(go('open', 'reserve'), /this one was validated/);
  fs.writeFileSync(path.join(out, 'validation', 'validation.json'), JSON.stringify({ candidate: { release: 'an earlier one' } }));
  await go('open', 'reserve');
  await refused(go('sums', 'reserve'), /the opening record is of the validation/);
  commit('reserve');
  await refused(go('sums', 'validation'), /the opening record is of the reserve/);
  const [one] = writeRanges(out, 'reserve', PLAN.reserve, { id: 'v2-p3', hash });
  const drawn = drawnByValidation(PLAN, population);
  const left = population([...new Set([...LISTED, ...drawn])]);
  assert.ok(left.flops.length >= 1 && left.flops.length < population(LISTED).flops.length);
  await go('sums', 'reserve');
  const stored = read(out, 'reserve', 'sums.json');
  assert.equal(stored.total, left.total);
  const [[sums]] = await everyFlop({ flops: left.flops, situations: [one.ranges] }, 1);
  assert.equal(stored.sums[0][0].mass, Buffer.from(sums.mass.buffer, sums.mass.byteOffset, sums.mass.byteLength).toString('base64'));
  // (so few flops that the eight draws repeat)
  const names = one.flops.map(({ name }) => name);
  const different = new Set(names).size;
  assert.ok(different < names.length);
  const [lines, solved] = [[], []];
  await go('flops', 'reserve', { log: (line) => lines.push(line), solveFlop: standIn(() => 0.5, solved) });
  assert.equal(solved.length, different);
  assert.match(lines[0], new RegExp(`^reserve: 8 flops, ${different} to solve$`));
  assert.ok(validation.length === 2 && fs.existsSync(from));
  await go('verdict', 'reserve');
  const judged = read(out, 'reserve', 'validation.json');
  assert.deepEqual([judged.pass, judged.verdict.rows.length], ['reserve', 1]);
  assert.deepEqual(verdictOf(judged, table('p3'), plan, { population }), judged.verdict);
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
  // the name a flop has by another code is that code's own, and by this one's what flopTask says
  const situation = { pot: 300, behind: 1300, ranges: TASK.ranges };
  assert.deepEqual(taskBy(solveCode(), situation, '4s8hJd'), { task, key });
  const old = taskBy('e'.repeat(64), situation, '4s8hJd');
  assert.deepEqual(old.task, other);
  assert.equal(old.key, createHash('sha256').update(canonicalJson(other)).digest('hex').slice(0, 32));
});

// ---- the order of the passes ----------------------------------------------------------------------------------------------
const near = (p, c) => (p === 0 ? 0.4 : 0.6) + 0.05 * (scatter(c, 5) - 0.5) * (p === 0 ? 1 : -1);

test('F13: the second pass is taken over whole and as it was, or not at all', async (t) => {
  const { out, from, old, go, store, take, situations, seams } = measurement(t, near);
  await store();
  const nothing = async (promise, why) => { await assert.rejects(promise, why); assert.deepEqual(fs.readdirSync(out), []); };
  for (const command of ['ranges', 'flops']) await refused(go(command, 'p2'), /of p2 are taken over/);
  await nothing(go('take'), { exitCode: 2 });
  await nothing(go('take', null, {}, '--from', out), { exitCode: 2 });
  await nothing(go('take', null, {}, '--from', 'there'), { exitCode: 2 });
  // a folder that has seen anything of a validation
  const solved_ = [];
  for (const [trace, make] of [['validation', (at_) => fs.mkdirSync(at_)], ['reserve', (at_) => fs.mkdirSync(at_)], ['opened.json', (at_) => fs.writeFileSync(at_, '{}')]]) {
    make(path.join(from, trace));
    await nothing(go('take', null, { solveFlop: standIn(near, solved_) }, '--from', from), { exitCode: 2, message: new RegExp(`has a ${trace}`) });
    fs.renameSync(path.join(from, trace), path.join(out, '..', `${path.basename(from)}-${trace}`));
    t.after(() => fs.rmSync(path.join(out, '..', `${path.basename(from)}-${trace}`), { recursive: true, force: true }));
  }
  assert.deepEqual(solved_, [], 'no solve was started for it');
  // other ranges than those named; ranges of another plan
  await nothing(go('take', null, { handed: { ...seams.handed, ranges: 'f'.repeat(64) } }, '--from', from), /not the ones that were handed over/);
  await nothing(go('take', null, { plan: { ...PLAN, sha: 'another' } }, '--from', from), /not of this plan/);
  // solves of another code than was said, one that is not there, one that is not of its name
  await nothing(go('take', null, { handed: { ...seams.handed, solves: 'c'.repeat(64) } }, '--from', from), /is not among the solves/);
  const some = path.join(from, 'flops', `${old.at(-1)}.json`);
  const text = fs.readFileSync(some, 'utf8');
  fs.renameSync(some, `${some}.away`);
  await nothing(take(), /is not among the solves/);
  fs.writeFileSync(some, text.replace(OLD, 'c'.repeat(64)));
  await nothing(take(), /not a solve of its name/);
  fs.writeFileSync(some, text);
  // one is solved again, the smallest: anything of it another, and nothing is taken
  const smallest = situations.map((one) => one.behind / one.pot).reduce((x, y) => Math.min(x, y));
  const again = [];
  for (const change of [(made) => { made.iterations = 80; }, (made) => { made.gap *= 1 + 1e-15; }, (made) => { const h = made.players[1].share.findIndex((x) => x > 0); made.players[1].share[h] += 2 ** -52; }, (made) => { const h = made.players[0].facing.findIndex((x) => x > 0); made.players[0].facing[h] *= 1 + 2 ** -52; }]) {
    await nothing(go('take', null, { solveFlop: async (one) => { again.push(one.task); const made = await standIn(near)(one); change(made); return made; } }, '--from', from), /solved again it is another/);
  }
  assert.ok(again.every(({ code, pot, behind }) => code === solveCode() && behind / pot === smallest));
  const before = contents(from);
  await take();
  assert.deepEqual(contents(from), before, 'the older folder stays as it was');
  assert.deepEqual(contents(out).filter((line) => !line.startsWith('p2/taken')), before.filter((line) => !line.startsWith('opening') && !line.includes('.away')));
  assert.equal(read(out, 'p2', 'taken.json').flops, old.length);
  // taken over by other code, or changed since: not read
  const taken = fs.readFileSync(path.join(out, 'p2', 'taken.json'), 'utf8');
  fs.writeFileSync(path.join(out, 'p2', 'taken.json'), taken.replace(solveCode(), 'b'.repeat(64)));
  await assert.rejects(go('sums', 'p2'), /taken over by other code/);
  fs.writeFileSync(path.join(out, 'p2', 'taken.json'), taken);
  const ranges = fs.readFileSync(path.join(out, 'p2', 'ranges.json'), 'utf8');
  fs.writeFileSync(path.join(out, 'p2', 'ranges.json'), `${ranges} `);
  await assert.rejects(go('sums', 'p2'), /not the ones that were handed over/);
});

test('F12, F13: the halves of the second pass, and the form that is chosen by them once', async (t) => {
  // (each flop has its own share, so what a group says tells which flops it is of)
  const truth = (p, c, flop) => (p === 0 ? 0.4 : 0.6) + (p === 0 ? 1 : -1) * 0.02 * LISTED.indexOf(flop);
  const { out, go, take, asked } = measurement(t, truth);
  await take();
  await refused(go('ranges', 'p3'), /no form is chosen/);
  await refused(go('fit', 'p2'), /no form is chosen/);
  await assert.rejects(go('forms'), /ENOENT/, 'the sums come first');
  await go('sums', 'p2');
  await go('forms');
  const halves = read(out, 'p2', 'halves.json');
  assert.deepEqual([halves.plan, halves.solves, halves.code, halves.ranges], [PLAN.sha, OLD, measureCode(), digest(out, 'p2', 'ranges.json')]);
  const ranges = read(out, 'p2', 'ranges.json').situations;
  halves.situations.forEach((one, s) => {
    assert.deepEqual([one.name, one.history, one.seats, one.reach], [ranges[s].name, ranges[s].history, ranges[s].seats, ranges[s].reach]);
    assert.deepEqual(one.groups.map(({ odd }) => odd), one.seats === 2 ? [0, 1] : [1], 'four flops from the second of the list on are of one group');
    for (const { odd, flops } of one.groups) assert.deepEqual(flops, [0, 2, 4, 6].map((place) => LISTED[place + odd]));
  });
  // another share on one flop of the list, in every situation at once: what is said without it stays to the last number
  for (const place of [5, 2]) {
    const other = measurement(t, (p, c, flop) => truth(p, c, flop) + (flop === LISTED[place] ? (p === 0 ? 0.1 : -0.1) : 0));
    await other.take();
    await other.go('sums', 'p2');
    await other.go('forms');
    read(other.out, 'p2', 'halves.json').situations.forEach((one, s) => {
      const before = halves.situations[s];
      const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
      assert.equal(same(one.shares, before.shares), !ranges[s].flops.some(({ name }) => name === LISTED[place]), one.name);
      one.groups.forEach(({ odd, shares, halves: two }, g) => {
        const mine = odd === place % 2;
        const half = [0, 4].includes(place - odd) ? 0 : 1;
        assert.deepEqual([same(shares, before.groups[g].shares), ...two.map((rows, h) => same(rows, before.groups[g].halves[h]))], mine ? [false, half !== 0, half !== 1] : [true, true, true], `${one.name}, group ${odd}, flop ${place}`);
      });
    });
  }
  const form = read(out, 'p2', 'form.json');
  assert.deepEqual([form.halves, form.code, form.taken, form.proceed], [digest(out, 'p2', 'halves.json'), measureCode(), 'O2', true]);
  assert.match(form.given, /may lean to either side/);
  // it was decided by the whole numbers that are kept, read as shares, with v1's own rows and the product's cards
  const [given] = asked;
  assert.deepEqual(given.situations[1].groups[0].halves[1][0].map((x) => Math.round(x * 1e4)), halves.situations[1].groups[0].halves[1][0]);
  const v1 = PRODUCT_EQR.v1();
  assert.deepEqual(given.v1(given.situations[0]).map((row) => row[7]), [0, 2].map((rel) => realization(v1, 2, 0, 4, rel, 7)));
  assert.deepEqual([given.pair.W, given.pair.E, given.models.two.W, given.models.two.E], [PAIR.pairW, PAIR.pairE, PAIR.pairW, PAIR.pairE]);
  assert.ok(Math.abs(given.models.more.m[0] - 6 / 1326) < 1e-15 && given.models.more.E.length === 169 * 169);
  // once
  const kept = contents(out);
  await refused(go('forms'), /it is not chosen again/);
  assert.deepEqual(contents(out), kept);
  assert.equal(asked.length, 1);
  await assert.rejects(go('ranges', 'p3'), { exitCode: 2, message: /no table of p2/ });
  assert.equal(asked.length, 2, 'it is worked out again before the third pass');
  await go('fit', 'p2');
  await assert.rejects(go('ranges', 'p3'), STARTED);
  // what halves.json says is another form, or it is not the file the form was chosen by, or other code chose
  await assert.rejects(go('ranges', 'p3', { decide: () => ({ ...GOES_ON, taken: 'O3' }) }), /is not what halves.json says/);
  const [halvesFile, formFile] = ['halves.json', 'form.json'].map((name) => path.join(out, 'p2', name));
  const [halvesText, formText] = [halvesFile, formFile].map((name) => fs.readFileSync(name, 'utf8'));
  fs.writeFileSync(halvesFile, `${halvesText} `);
  await assert.rejects(go('ranges', 'p3'), /not what the form was chosen by/);
  fs.writeFileSync(halvesFile, halvesText);
  fs.writeFileSync(formFile, formText.replace(measureCode(), 'a'.repeat(64)));
  await assert.rejects(go('ranges', 'p3'), /by other code/);
  fs.writeFileSync(formFile, JSON.stringify({ ...form, forms: {} }));
  await assert.rejects(go('ranges', 'p3'), /is not what halves.json says/);
  fs.writeFileSync(formFile, formText);
  await assert.rejects(go('ranges', 'p3'), STARTED);
});

test('F13: a form that may not go on opens no pass, however often it is asked', async (t) => {
  const { go, take } = measurement(t, near, { decision: { ...GOES_ON, proceed: false, why: ['P1, which is no candidate, does better'] } });
  await take();
  await go('sums', 'p2');
  await go('forms');
  for (let k = 0; k < 2; k += 1) for (const [command, pass] of [['fit', 'p2'], ['ranges', 'p3']]) await refused(go(command, pass), /does not go on: P1, which is no candidate, does better \(ask\)/);
});

test('F13: the one form.json that was ruled on goes on, though it says not to: it, and no other; what it says stays, and the opening says by which ruling', async (t) => {
  const decision = { ...GOES_ON, proceed: false, conditions: [true, true, true, false], why: ['the bias is above its limits'] };
  const { out, go, take, seams, fitted, checked } = measurement(t, near, { decision });
  await take();
  await go('sums', 'p2');
  await go('forms');
  const file = path.join(out, 'p2', 'form.json');
  const text = fs.readFileSync(file, 'utf8');
  const ruling = { form: digest(file), code: measureCode(), failed: 'one condition', ruling: 'a ruling' };
  await refused(go('fit', 'p2'), /does not go on/);
  for (const other of [{ ...ruling, form: 'f'.repeat(64) }, null]) await refused(go('fit', 'p2', { ruled: other }), /does not go on/);
  // (made by the code the ruling names, whatever code this is; by another it is refused)
  await assert.rejects(go('fit', 'p2', { ruled: { ...ruling, code: 'e'.repeat(64) } }), /by other code/);
  const older = text.replace(measureCode(), 'a'.repeat(64));
  fs.writeFileSync(file, older);
  const ruledOlder = { ...ruling, form: digest(file), code: 'a'.repeat(64) };
  await assert.rejects(go('fit', 'p2', { ruled: ruling }), /by other code/);
  await go('fit', 'p2', { ruled: ruledOlder });
  const lines = [];
  await assert.rejects(go('ranges', 'p3', { ruled: ruledOlder, log: (line) => lines.push(line) }), STARTED);
  assert.ok(lines.some((line) => /says not to go on \(the bias is above its limits\); it goes on by a ruling: a ruling/.test(line)), lines.join());
  // it is still worked out again: a ruling is of what halves.json says
  await assert.rejects(go('ranges', 'p3', { ruled: ruledOlder, decide: () => ({ ...decision, taken: 'O3' }) }), /is not what halves.json says/);
  assert.equal(fs.readFileSync(file, 'utf8'), older, 'what it says is not touched');
  Object.assign(seams, { ruled: ruledOlder });
  await fitted('p3', 'p2');
  checked('p3');
  await go('open', 'validation');
  const record = read(out, 'opening-validation.json');
  assert.deepEqual([record.form, record.ruled], [ruledOlder.form, ruledOlder]);
});

test('F13: the ruling the tool has is of the form.json that is kept, which says not to go on and why; with it the measurement goes on without being told to', async (t) => {
  const kept = (name) => new URL(`../training/preflop-solver/eqr-v2-${name}.json`, import.meta.url);
  const text = fs.readFileSync(kept('form'), 'utf8');
  const form = JSON.parse(text);
  assert.deepEqual([RULED.form, RULED.code], [createHash('sha256').update(text).digest('hex'), form.code]);
  assert.equal(form.halves, createHash('sha256').update(fs.readFileSync(kept('halves'))).digest('hex'));
  assert.deepEqual([form.taken, form.proceed, form.conditions, form.why], ['O3', false, [true, true, true, false], ['the bias is above its limits']]);
  assert.equal(form.plan, loadPlan().sha);
  assert.match(RULED.failed, new RegExp(`${(100 * form.bias.beyond).toFixed(1).replace('.', '\\.')} points.*the limit is 5`));
  // nothing is given here but the folder: the plan, the ruling and the rest are the tool's own. (The next thing that is asked for is the ranges, which are not there.)
  const out = folder(t);
  fs.mkdirSync(path.join(out, 'p2'));
  for (const name of ['form', 'halves']) fs.copyFileSync(kept(name), path.join(out, 'p2', `${name}.json`));
  await assert.rejects(main(['fit', '--out', out, '--pass', 'p2'], { log: quiet }), /ENOENT.*ranges\.json/);
  fs.writeFileSync(path.join(out, 'p2', 'form.json'), text.replace('"proceed":false', '"proceed":false '));
  await assert.rejects(main(['fit', '--out', out, '--pass', 'p2'], { log: quiet }), /by other code/);
});

test('F13: the second pass\'s table is no candidate; the third\'s is, when it does well on its own data and its ranges stand still; the fourth\'s, once, when they do not', async (t) => {
  const { out, go, second, fitted, checked, table, commit } = measurement(t, near);
  await second();
  for (const pass of ['check', 'p4']) await refused(go('ranges', pass), /no table of p3 yet/);
  for (const pass of ['validation', 'reserve']) { await refused(go('open', pass), /no table of p3 yet/); await refused(go('ranges', pass), /is not opened in this copy/); }
  await fitted('p3', 'p2');
  // the check: none yet, of another table, and then a range that moved by exactly five points of all hands, or by one combo's millionth more
  await refused(go('open', 'validation'), /the check comes first/);
  await refused(go('ranges', 'p4'), /the check comes first/);
  await assert.rejects(go('ranges', 'check'), STARTED);
  checked('p3', () => {}, 'another');
  for (const [command, pass] of [['open', 'validation'], ['ranges', 'p4']]) await refused(go(command, pass), /not of the table of p3/);
  const moved = (more) => (rows) => {
    // (offsuit classes, twelve combos each, take what is wanted off the range of one player; the pairs, six each, the rest)
    let left = 0.05 * 1326e6 + more;
    const row = rows[2].reach[1];
    for (const combos of [12, 6, 4]) for (let c = 0; c < 169; c += 1) if (comboCount(HAND_CLASSES[c]) === combos && left >= combos) { const take = Math.min(row[c], Math.floor(left / combos)); row[c] -= take; left -= take * combos; }
    assert.equal(left, 0);
  };
  checked('p3', moved(4));
  await refused(go('open', 'validation'), /p4 comes first/);
  await assert.rejects(go('ranges', 'p4'), STARTED);
  assert.deepEqual(fs.readdirSync(out).filter((name) => name.startsWith('opening')), [], 'what was refused opened nothing');
  checked('p3', moved(0));
  await refused(go('ranges', 'p4'), /those of p3 stand still/);
  await go('open', 'validation');
  // on its own data the candidate does no better than v1 by enough
  fs.rmSync(path.join(out, 'opening-validation.json'));
  const files = ['measured.json', 'table.json', 'curves.json'].map((name) => path.join(out, 'p3', name));
  const [measuredText, tableText, curveText] = files.map((name) => fs.readFileSync(name, 'utf8'));
  const worse = JSON.parse(measuredText);
  for (const one of worse.situations) one.shares = one.shares.map((row, p) => row.map((x) => x + (p === 0 ? 1500 : -1500)));
  const text = `${JSON.stringify(worse)}\n`;
  const poor = JSON.parse(tableText);
  poor.source.measured = createHash('sha256').update(text).digest('hex');
  fs.writeFileSync(files[0], text);
  fs.writeFileSync(files[1], JSON.stringify(poor));
  checked('p3');
  await refused(go('open', 'validation'), /the validation is not opened \(ask\)/);
  // files of another fit, a table that other code fitted, one of another form
  fs.writeFileSync(files[1], tableText);
  await assert.rejects(go('ranges', 'check'), /are not what v2-p3 was fitted to/);
  fs.writeFileSync(files[0], measuredText);
  fs.writeFileSync(files[2], `${curveText} `);
  await assert.rejects(go('ranges', 'check'), /are not what v2-p3 was fitted to/);
  fs.writeFileSync(files[2], curveText);
  for (const [key, why] of [['code', /was fitted by other code/], ['chosen', /not of the form that was chosen/], ['plan', /are not what v2-p3 was fitted to/]]) {
    const other = JSON.parse(tableText);
    other.source[key] = 'e'.repeat(64);
    fs.writeFileSync(files[1], JSON.stringify(other));
    await assert.rejects(go('ranges', 'check'), why);
  }
  fs.writeFileSync(files[1], tableText);
  // the fourth pass: from then on its table is the candidate, and there is no fifth
  checked('p3', moved(4));
  await fitted('p4', 'p3');
  await refused(go('open', 'validation'), /not of the table of p4/);
  checked('p4', moved(4));
  await refused(go('open', 'validation'), /is not opened \(ask\)/);
  await refused(go('ranges', 'p4'), /not of the table of p3/);
  checked('p4');
  await go('open', 'validation');
  assert.equal(read(out, 'opening-validation.json').candidate, releaseHash(table('p4')));
  assert.equal(read(out, 'opening-validation.json').of, 'p4');
  // and it is the fourth's table, and its curves, that the validation is of from then on
  commit();
  await assert.rejects(go('ranges', 'validation'), STARTED);
  writeRanges(out, 'validation', PLAN.validation, { id: 'v2-p3', hash: table('p3').hash });
  for (const command of ['flops', 'sums', 'verdict']) await assert.rejects(go(command, 'validation'), /the ranges of validation were not solved with v2-p4 as it is/, command);
  writeRanges(out, 'validation', PLAN.validation, { id: 'v2-p4', hash: table('p4').hash });
  for (const command of ['flops', 'sums', 'verdict']) await go(command, 'validation');
  const { candidate } = read(out, 'validation', 'validation.json');
  assert.deepEqual(candidate, { id: 'v2-p4', hash: table('p4').hash, release: releaseHash(table('p4')) });
  assert.notEqual(candidate.hash, table('p3').hash);
});

test('F13: without the record of its opening in this copy of the code, or with another, no command of a validation does anything', async (t) => {
  const { out, go, second, fitted, checked, commit, table, seams } = measurement(t, near);
  await second();
  await fitted('p3', 'p2');
  checked('p3');
  await refused(go('open', 'p3'), /the validation or the reserve/);
  await go('open', 'validation');
  const record = read(out, 'opening-validation.json');
  assert.deepEqual(record, { schema: 1, pass: 'validation', of: 'p3', plan: PLAN.sha, code: contentsOf(measureSources()), form: digest(out, 'p2', 'form.json'), candidate: releaseHash(table('p3')), curves: digest(out, 'p3', 'curves.json'), effects: table('p3').definition.effects,
    fourbet: PLAN.fourbet.map((one) => ({ situation: situationName(one), cell: '4bet/b2', group: one.group, flops: flopsOf(one, 'fourbet', { population }).map(({ name }) => name) })) });
  await refused(go('open', 'validation'), /it is not opened again/);
  await refused(go('open', 'fourbet'), /the validation or the reserve/);
  writeRanges(out, 'validation', PLAN.validation, { id: 'v2-p3', hash: table('p3').hash });
  const started = [];
  const all = async (why) => {
    const before = contents(out);
    for (const pass of ['validation', 'fourbet']) for (const command of ['ranges', 'flops', 'sums', 'verdict']) await refused(go(command, pass, { solveFlop: standIn(near, started), startPreflop: async () => { started.push(command); } }), why);
    assert.deepEqual([contents(out), started], [before, []]);
  };
  await all(/is not opened in this copy of the code/);
  for (const key of ['plan', 'code', 'form', 'candidate', 'curves', 'of']) { fs.writeFileSync(seams.opening, JSON.stringify({ ...record, [key]: 'another' })); await all(new RegExp(`was opened for another ${key}`)); }
  const bent = structuredClone(record);
  bent.effects[1].ip[3] += 1;
  fs.writeFileSync(seams.opening, JSON.stringify(bent));
  await all(/was opened for another effects/);
  const redrawn = structuredClone(record);
  redrawn.fourbet[1].flops.reverse();
  fs.writeFileSync(seams.opening, JSON.stringify(redrawn));
  await all(/was opened for another fourbet/);
  fs.writeFileSync(seams.opening, JSON.stringify({ ...record, pass: 'reserve' }));
  await all(/the opening record is of the reserve/);
  commit();
  await assert.rejects(go('ranges', 'validation'), STARTED);
  await go('flops', 'validation');
  await go('sums', 'validation');
  await go('verdict', 'validation');
  // the four-bet pots, opened with it: their ranges are the candidate's, their flops drawn, their errors told; the validation is not read again, nor written
  const judged = contents(path.join(out, 'validation'));
  await assert.rejects(go('ranges', 'fourbet'), STARTED);
  writeRanges(out, 'fourbet', PLAN.fourbet, { id: 'v2-p3', hash: table('p3').hash });
  const wrong = (p) => (p === 0 ? 0.55 : 0.45); // (the table says 0.4 of the first player, v1 says more)
  for (const command of ['flops', 'sums', 'verdict']) await go(command, 'fourbet', { solveFlop: standIn(wrong) });
  assert.deepEqual(contents(path.join(out, 'validation')), judged);
  const told = read(out, 'fourbet', 'fourbet.json');
  assert.deepEqual([told.pass, told.verdict, told.told.adopted, told.told.conditions, told.situations.map(({ name }) => name)], ['fourbet', undefined, undefined, undefined, PLAN.fourbet.map(situationName)]);
  for (const { bias, candidate } of told.told.rows) assert.ok(Math.abs(bias / UNIT + 0.15) < 0.03 && candidate > 0, `${bias}`);
  const { told: numbers_, ...stored } = told;
  assert.deepEqual(fourbetOf(stored, table('p3'), PLAN, { population }), numbers_, 'told again from the whole numbers that are kept');
  assert.throws(() => verdictOf(stored, table('p3'), PLAN, { population }), /another table/, 'and no verdict can be made of it');
  assert.throws(() => fourbetOf({ ...stored, pass: 'validation' }, table('p3'), PLAN, { population }), /another table/);
  const bent_ = structuredClone(table('p3').definition);
  bent_.effects[0].ip[7] += 1;
  assert.throws(() => fourbetOf(stored, buildEqrTable(bent_), PLAN, { population }), /another table/, 'nor of another candidate');
  assert.throws(() => fourbetOf({ ...stored, situations: [...stored.situations].reverse() }, table('p3'), PLAN, { population }), /not the planned situation/);
  // with the record in the copy another is not made, even where the folder has none
  fs.rmSync(path.join(out, 'opening-validation.json'));
  await refused(go('open', 'validation'), /it is not opened again/);
  // gone on with whatever the check says by now; but not once there is another candidate
  checked('p3', () => {}, 'another');
  await assert.rejects(go('ranges', 'validation'), STARTED);
  fs.mkdirSync(path.join(out, 'p4'));
  const next = read(out, 'p3', 'table.json');
  for (const name of ['measured.json', 'curves.json']) fs.copyFileSync(path.join(out, 'p3', name), path.join(out, 'p4', name));
  fs.writeFileSync(path.join(out, 'p4', 'table.json'), JSON.stringify({ ...next, id: 'v2-p4', source: { ...next.source, pass: 'p4' } }));
  await all(/was opened for another (of|candidate)/);
});

test('E13: the passes from the preflop solves on: the fourth from the check that asks for it to the check of what it made; how far the ranges moved stays with it', async (t) => {
  const plan = { sha: 'a plan of four pots', calibration: [[15, '0l 1k', 'limped/b4'], [25, '0r250 1c', 'raised/b3'], [40, '0r300 1r1050 0c', '3bet/b2'], [100, '0r300 1r1200 0r2760 1c', '4bet/b2']]
    .map(([bb, history, cell]) => at(2, bb, cell, 0, { history })), validation: [], reserve: [] };
  const chance = (more) => (node, i, c) => 1 + ((c * 7 + i * 5 + node.history.length * 3) % 11) + (i === 1 ? more : 0);
  const { out, go, second, table } = measurement(t, near, { plan });
  await second();
  const solved = (pass, more) => go('ranges', pass, { startPreflop: preflopStandIn(chance(more)) });
  const rest = async (pass) => { for (const command of ['flops', 'sums', 'fit']) await go(command, pass); };
  await solved('p3', 0);
  await rest('p3');
  assert.equal(Object.hasOwn(read(out, 'p3', 'ranges.json'), 'moved'), false);
  await solved('check', 9);
  await solved('p4', 9);
  await rest('p4');
  // by hand: the widest of what each player's range takes in and gives up, in combos times millionths
  const [before, after] = ['p3', 'check'].map((pass) => read(out, pass, 'ranges.json').situations);
  const wide = (row) => row.reduce((sum, x, c) => sum + x * comboCount(HAND_CLASSES[c]), 0);
  const most = Math.max(...before.flatMap((one, s) => [0, 1].map((p) => Math.abs(wide(one.reach[p]) - wide(after[s].reach[p])))));
  assert.ok(most > 0.05 * 1326e6);
  assert.equal(read(out, 'p4', 'ranges.json').moved, most);
  assert.deepEqual(read(out, 'p4', 'ranges.json').eqr, { id: 'v2-p3', hash: table('p3').hash });
  // its own check takes the place of the one before, which is still told
  await solved('check', 9);
  assert.equal(read(out, 'check', 'ranges.json').eqr.hash, table('p4').hash);
  assert.equal(read(out, 'p4', 'ranges.json').moved, most);
  await refused(solved('p4', 9), /not of the table of p3/);
});

test('two situations on another tree, of the pass the validation was opened for: four flops of each, and how far the shares move', async (t) => {
  const plan = { ...PLAN, calibration: ['limped/b4', 'raised/b3', '3bet/b2', '4bet/b2'].flatMap((cell) => [at(2, 25, cell, 0), at(6, 25, cell, 1)]) };
  const { out, go, second, fitted, checked, commit, table } = measurement(t, near, { plan });
  const trees = [];
  // (the standard tree gives the first player more, by the class and by the flop)
  const more = (c, flop) => 0.02 + 0.03 * (scatter(c, 8) - 0.5) + 0.01 * (flop.charCodeAt(0) % 3);
  const solver = async (one) => { trees.push(one.task.tree.bet.length); return standIn((p, c, flop) => 0.5 + (p === 0 ? 1 : -1) * (one.task.tree.bet.length > 1 ? more(c, flop) : 0))(one); };
  const none = async (pass, why) => { await refused(go('trees', pass, { solveFlop: solver }), why); assert.deepEqual(trees, [], 'nothing was solved for it'); };
  await second();
  await none('p2', /of p3 or p4/);
  // the ranges of a pass alone are no candidate, nor is a table no validation was opened for
  writeRanges(out, 'p3', plan.calibration, { id: 'v2-p2', hash: table('p2').hash }, measureCode(), plan);
  await none('p3', /is not opened in this copy/);
  await fitted('p3', 'p2');
  await none('p3', /is not opened in this copy/);
  await fitted('p4', 'p3');
  checked('p4');
  await go('open', 'validation');
  commit();
  // (it was opened for the fourth's; the light tree's flops are there already, by another stand-in, and are solved again by this one)
  await none('p3', /the pass whose table the validation was opened for/);
  fs.rmSync(path.join(out, 'flops'), { recursive: true });
  await go('trees', 'p4', { solveFlop: solver });
  assert.deepEqual([trees.filter((n) => n === 1).length, trees.filter((n) => n > 1).length], [8, 8]);
  const { situations } = read(out, 'p4', 'trees.json');
  assert.deepEqual(situations.map(({ cell, flops }) => [cell, flops.length]), [['4bet/b2', 4], ['3bet/b2', 4]]);
  // by hand: a class moves by the mean of what it gains on the four flops, each by what its hands meet there and by what the flop stands for
  const written = read(out, 'p4', 'ranges.json').situations;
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
  for (const argv of [['flops', '--pass', 'p3'], ['flops', '--out', 'here', '--pass', 'p3'], ['flops', '--out', '/x', '--pass', 'p1'], ['flops', '--out', '/x'], ['dance', '--out', '/x', '--pass', 'p3'], ['fit', '--out', '/x', '--pass', 'validation'], ['verdict', '--out', '/x', '--pass', 'p3'],
    ['flops', '--out', '/x', '--pass', 'p3', '--tree', 'light'], ['ranges', '--out', '/x', '--pass', 'p3', '--table', 'v1'], ['forms', '--out', '/x', '--pass', 'p3'], ['take', '--out', '/x', '--pass', 'p2', '--from', '/y'], ['flops', '--out', '/x', '--pass', 'p3', '--threads', '0'], ['flops', '--out', '/x', '--pass', 'p3', '--seconds', '0'], ['flops', '--colour', 'red'], []]) {
    await assert.rejects(async () => main(argv, { log: quiet, plan: PLAN, population }), (error) => error.exitCode === 2, argv.join(' '));
  }
  assert.deepEqual([HANDED.ranges.length, HANDED.solves.length], [64, 64]);
});
