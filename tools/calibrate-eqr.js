// The runs behind the EQR table v2 (#498 PR-C2, DESIGN §14.3): it solves the preflop games of a pass, solves flops with the ranges
// they end in, and makes the table and its verdict from what they give. A development tool: no service, page or test starts it, it
// reads no store, and all it writes is under the folder it is given.
//
//   node tools/calibrate-eqr.js ranges  --out DIR --pass P [--table v1|FILE] [--tables DIR]
//   node tools/calibrate-eqr.js flops   --out DIR --pass P [--seconds N] [--only TEXT]
//   node tools/calibrate-eqr.js sums    --out DIR --pass P          what the curve needs of every flop, on --threads threads
//   node tools/calibrate-eqr.js fit     --out DIR --pass p1|p2|p3   DIR/P/measured.json, curves.json and, last, table.json
//   node tools/calibrate-eqr.js trees   --out DIR --pass p2|p3 [--seconds N]   DIR/P/trees.json: two situations on the standard tree as well
//   node tools/calibrate-eqr.js verdict --out DIR --pass validation|reserve --table FILE   DIR/P/validation.json
//
//   passes: p1, p2, p3 (calibration), check (the calibration's ranges on the candidate), validation, reserve
//   --tables: the folder that holds allin3-v1.bin (default: the solver cache)    --threads: the workers of a solve (default 5)
//
// The order is DESIGN §14.3.6's and is held to: p1 on v1, p2 on the table of p1, p3 (only when `check` finds a range moved) on that of p2; the check, the
// validation and the reserve on the candidate, the table of p2 or p3. The validation's games are not solved before the candidate has done well
// enough on what it was fitted to and its ranges stand still. The validation is of one candidate and of the code it was opened with (DIR/P/opened.json): it
// can be gone on with, not opened again for another. The reserve, once, is for another candidate than the one that was validated.
//
// A measurement is made by one frozen copy of the code, from the first pass to the verdict: ranges, sums, tables and an opened validation say which code
// made them (`measureCode`) and are refused by any other. Only the solved flops outlive a change of the rest.
//
// `flops` leaves off when the next solve would not fit into its seconds; started again it goes on. A solve is a file named by everything it
// is a solve of (tools/eqr-flop-solve.js flopTask: the pot, the stack, both ranges, the tree, the flop, when it stops, the code): what was left by other
// ranges, another rule or other code has another name and is never read. A file is whole or not there: it is written beside its name and renamed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { openAllin2, openAllin3 } from '../training/pushfold/allin-tables.js';
import { pairSource, tripleSource } from '../training/pushfold/pf-source.js';
import { buildIndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { labDescriptor, labModelKind } from '../training/preflop-solver/request.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { SPEC_SCHEMA } from '../training/preflop-solver/versions.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { flopEndsOf, reachReader } from '../training/preflop-solver/flop-ends.js';
import { canonicalJson, sha256Hex } from '../training/preflop-solver/identity.js';
import {
  HANDS, calibrationShares, canonicalFlop, centred, drawFlop, drawnShares, equitiesOf, fitCurve, flopClasses, flopPopulation, handClass, solveRange, strengthOf,
} from '../training/preflop-solver/eqr-measure.js';
import { cellsOf, dealWeights, predictedShares, readSituation } from '../training/preflop-solver/eqr-fit.js';
import { UNIT, errorOf, mayBeValidated, toldError, validationVerdict, wholeOf, widestDraw } from '../training/preflop-solver/eqr-verdict.js';
import { POT_TYPES, PRODUCT_EQR, RELS, buildEqrTable, gridDefinition, realization } from '../training/preflop-solver/eqr.js';
import { HAND_CLASSES, cardStr, comboCount } from '../shared/poker-eval.js';
import { digestOf, flopTask, solveFlop } from './eqr-flop-solve.js';
import { everyFlop } from './eqr-flop-sums.js';
import { startPreflopSolve } from './lab-solver-preflop.js';
import { loadVerifiedPushFoldTables } from './pushfold-tables.js';
import { solverMemory } from './solver-resources.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const PLAN_FILE = path.join(ROOT, 'training/preflop-solver/eqr-v2-plan.json');
/** The first eight flops of the list issue 577 drew up to stand for all of them (its draft of 2026-12-28), copied: the calibration's flops. */
export const CALIBRATION_FLOPS = Object.freeze(['Jc8c4d', '9c7d3h', 'AcQdTc', 'Kc4d4h', 'Qc5d2d', 'AcTd5h', 'JcJd7c', 'KcTd5c']);
const PASSES = Object.freeze({ p1: 'calibration', p2: 'calibration', p3: 'calibration', check: 'calibration', validation: 'validation', reserve: 'reserve' });

const usage = (message) => Object.assign(new Error(message), { exitCode: 2 });
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text);
  fs.renameSync(temporary, file);
}
const base64 = (values) => Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString('base64');
const doubles = (text) => { const bytes = Buffer.from(text, 'base64'); return new Float64Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)); };

// ---- the code ----------------------------------------------------------------------------------------------------------
/**
 * The files the numbers of a measurement come from, from the preflop solves to the verdict: whole folders, so that nothing they read is forgotten, and the
 * hashes the all-in tables are held to. (The plan is held to its own.)
 */
export const measureSources = () => [...['shared', 'training/preflop-solver', 'training/pushfold', 'training/ranges', 'training/solver'].flatMap((folder) => fs.readdirSync(path.join(ROOT, folder)).filter((name) => name.endsWith('.js')).map((name) => `${folder}/${name}`)),
  'training/data/allin2-v1.sha256', 'training/data/allin3-v1.sha256', 'training/data/preflop-equity-v1.js',
  ...['calibrate-eqr', 'eqr-flop-solve', 'eqr-flop-sums', 'lab-solver-preflop', 'lab-solver-preflop-thread', 'pushfold-tables', 'solver-cache-dir', 'solver-hot-check', 'solver-resources', 'solver-worker-thread', 'solver-workers'].map((name) => `tools/${name}.js`)].sort();
let digest = null;
/**
 * The digest of those files. Ranges, sums, a table and an opened validation say which code made them and are read by no other: a measurement is made
 * by one frozen copy from end to end. A flop solve, which takes the time, has a digest of its own and outlives a change of the rest.
 */
export const measureCode = () => (digest ??= digestOf(measureSources()));

// ---- the plan --------------------------------------------------------------------------------------------------------
/** The frozen list of situations: `{ sha, calibration, validation, reserve }`. */
export function loadPlan(file = PLAN_FILE) {
  const text = fs.readFileSync(file, 'utf8');
  return Object.freeze({ sha: sha256Hex(text), ...JSON.parse(text) });
}
export const situationName = ({ seats, bb, ante, history }) => `${seats}|${bb}|${ante}|${history}`;
const flopCards = (name) => canonicalFlop([name.slice(0, 2), name.slice(2, 4), name.slice(4, 6)]);
const flopNamed = (name) => flopCards(name).map(cardStr).join('');

/**
 * The flops a situation is solved on in a pass, as `{ k, name }` (canonical names). A calibration takes the listed flops: two in the
 * first pass, in the later ones all eight, or every other one of them for a situation of a cell with three or more. A validation draws eight from the
 * flops the calibration did not take, the reserve from those neither took (`used`: what the validation drew).
 */
export function flopsOf(situation, pass, { used = [], population = flopPopulation } = {}) {
  const listed = CALIBRATION_FLOPS.map(flopNamed);
  if (PASSES[pass] === 'calibration') {
    const from = situation.index;
    const steps = pass === 'p1' ? [0, 4] : situation.boards === 8 ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 2, 4, 6];
    return steps.map((step, k) => ({ k, name: listed[(from + step) % 8] }));
  }
  const from = population(pass === 'reserve' ? [...new Set([...listed, ...used])] : listed);
  return Array.from({ length: 8 }, (_, k) => ({ k, name: drawFlop(`eqr-v2|${pass}|${situationName(situation)}|${k}`, from).name }));
}
/** Every flop the validation draws (what the reserve leaves out). */
export const drawnByValidation = (plan, population = flopPopulation) => plan.validation.flatMap((situation) => flopsOf(situation, 'validation', { population }).map(({ name }) => name));

// ---- the preflop games ----------------------------------------------------------------------------------------------
/** The EQR table a pass is solved with: v1, or a table file this tool wrote. */
function tableNamed(name) {
  if (Object.hasOwn(PRODUCT_EQR, name)) return { eqr: name, options: {}, table: PRODUCT_EQR[name]() };
  if (!path.isAbsolute(name)) throw usage('--table is the name of a table or the absolute path of a table file');
  // (a table that is not the product's has a name of its own: the spec takes it by its content)
  const table = buildEqrTable(gridDefinition(readJson(name)));
  return { eqr: table.id, options: { eqrTable: table }, table };
}

/** What a pass is solved with, by the pass its table was fitted to (undefined: v1). */
const TABLE_OF = Object.freeze({ p1: [undefined], p2: ['p1'], p3: ['p2'], check: ['p2', 'p3'], validation: ['p2', 'p3'], reserve: ['p2', 'p3'] });

async function preflopRanges({ out, pass, table: tableName, tablesDir, threads, log, seams }) {
  const { plan, population } = seams;
  const table = tableNamed(tableName);
  if (!TABLE_OF[pass].includes(table.table.definition.source?.pass) || (pass === 'p1' && table.eqr !== 'v1')) throw usage(`${pass} is solved with the table of ${TABLE_OF[pass].map((one) => one ?? 'v1').join(' or ')}`);
  if (pass !== 'p1') lineageOf(out, table.table, plan);
  // (why there is a third pass stays with its ranges: the check is the next candidate's by then)
  const moved = pass === 'p3' ? movedMost(out, table.table, plan) : null;
  if (moved !== null && moved <= MOVED) throw usage('p3 is for a candidate whose ranges moved: those of p2 stand still');
  if (pass === 'validation' || pass === 'reserve') openOnce(out, pass, table.table, plan, log);
  const list = plan[PASSES[pass]];
  const games = new Map();
  for (const situation of list) {
    const name = `${situation.seats}|${situation.bb}|${situation.ante}`;
    if (!games.has(name)) games.set(name, []);
    games.get(name).push(situation);
  }
  const found = new Map();
  let eqr = null;
  for (const [name, situations] of games) {
    const [seats, bb, ante] = name.split('|').map(Number);
    const bytes = loadVerifiedPushFoldTables({ seats, ...(tablesDir === null ? {} : { dir: tablesDir }) });
    const pins = { pair: bytes.pair.sha256, ...(bytes.triple ? { triple: bytes.triple.sha256 } : {}) };
    const { spec, tables } = resolveSpec({ schema: SPEC_SCHEMA, seats, stacks: new Array(seats).fill(bb * 100), ante, eqr: table.eqr }, table.options);
    eqr = { id: spec.eqr.id, hash: spec.eqr.hash };
    const at = performance.now();
    const pair = openAllin2(bytes.pair.bytes, bytes.pair.sha256);
    const triple = bytes.triple ? openAllin3(bytes.triple.bytes, bytes.triple.sha256) : null;
    const kind = labModelKind(seats);
    const loadModel = () => (kind === 'joint2' ? jointModel(2, { pair: pairSource(pair) }, { pair: pins.pair })
      : kind === 'joint3' ? jointModel(3, { pair: pairSource(pair), triple: tripleSource(triple) }, pins, { shared: threads > 0 })
        : independentModel(modelSnapshot(buildIndependentModel({ pairTable: pair, tripleTable: triple }), true), pins, { shared: threads > 0 }));
    const solver = await seams.startPreflop({ spec, tables, descriptor: labDescriptor(seats, { pair: bytes.pair.bytes.length, triple: bytes.triple ? bytes.triple.bytes.length : 0 }),
      maxBytes: solverMemory(), threads, active: Infinity, loadModel, roundTripMs: 600_000 });
    let result;
    let confirmed = false;
    try {
      for (let state = await solver.step(25); !state.done;) state = await solver.step(25);
      result = await solver.result();
    } finally { ({ confirmed } = await solver.close()); }
    if (!confirmed) throw new Error(`${name}: a worker of the preflop solve was not seen to end: nothing more is started`);
    if (!result.converged) throw new Error(`${name}: the solve did not reach its target`);
    const ends = new Map(flopEndsOf(buildTree(spec, tables)).map((end) => [end.history, end]));
    const reachOf = reachReader(result, seats);
    for (const situation of situations) {
      const end = ends.get(situation.history);
      if (end === undefined) throw new Error(`${situationName(situation)} is no flop end of two seats`);
      const reach = reachOf(situation.history);
      // (the reach in whole millionths, which weighs the deals, and the ranges of the flop solves: each from the solve's own numbers, rounded once)
      found.set(situationName(situation), { pot: end.pot, behind: end.behind, potType: end.potType, band: end.band, reach: end.seats.map((seat) => Array.from(reach[seat], (x) => Math.round(x * 1e6))), ranges: end.seats.map((seat) => solveRange(reach[seat])) });
    }
    log(`${seats} seats ${bb} BB ante ${ante}: ${result.iterations} iterations, ${((performance.now() - at) / 1000).toFixed(1)} s`);
  }
  const used = pass === 'reserve' ? drawnByValidation(plan, population) : [];
  const situations = list.map((situation) => {
    const { pot, behind, potType, band, reach, ranges } = found.get(situationName(situation));
    if (`${POT_TYPES[potType]}/b${band}` !== situation.cell) throw new Error(`${situationName(situation)} is not in its cell`);
    return { name: situationName(situation), cell: situation.cell, group: situation.group, why: situation.why, index: situation.index, seats: situation.seats, bb: situation.bb, ante: situation.ante, history: situation.history,
      potType, band, pot, behind, reach, ranges, flops: flopsOf(situation, pass, { used, population }) };
  });
  const file = path.join(out, pass, 'ranges.json');
  writeAtomic(file, `${JSON.stringify({ schema: 1, pass, plan: plan.sha, code: measureCode(), eqr, ...(moved === null ? {} : { moved }), situations })}\n`);
  log(`${file}: ${situations.length} situations on table ${eqr.id}`);
  if (pass === 'check') movedMost(out, table.table, plan, log);
}

/** The ranges of a pass, checked against the plan and the code. */
export function loadRanges(out, pass, plan) {
  const ranges = readJson(path.join(out, pass, 'ranges.json'));
  if (ranges.schema !== 1 || ranges.pass !== pass || ranges.plan !== plan.sha) throw new Error('the ranges are not of this plan');
  if (ranges.code !== measureCode()) throw new Error(`the ranges of ${pass} were made by other code: they are made again`);
  return ranges;
}

// ---- the flops --------------------------------------------------------------------------------------------------------
const flopFile = (out, key) => path.join(out, 'flops', `${key}.json`);

/** A stored solve of a task: per player the opposing weight and the share of every hand (by hand index); null when there is none. */
export function readFlop(out, { task, key }) {
  let text;
  try { text = fs.readFileSync(flopFile(out, key), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const stored = JSON.parse(text);
  if (canonicalJson(stored.task) !== canonicalJson(task)) throw new Error(`${key}: not a solve of its name`);
  const players = stored.players.map(({ facing, share }) => ({ facing: doubles(facing), share: doubles(share) }));
  if (players.length !== 2 || players.some(({ facing, share }) => facing.length !== HANDS || share.length !== HANDS)) throw new Error(`${key}: a solve has every hand of two players`);
  return { ...stored, players };
}

/** How long a flop solve lasts, about: by the SPR (seconds on five threads; DESIGN §14.3.7), with room. */
// (the standard tree is solved of the two small cells alone: some times the light one's)
const aboutSeconds = ({ situation: { pot, behind }, task }) => { const spr = behind / pot; return (spr < 2 ? 30 : spr < 4 ? 60 : spr < 7 ? 80 : spr < 12 ? 90 : 120) * (task.tree.bet.length > 1 ? 4 : 1); };

async function solveFlops({ out, pass, seconds, only, threads, log, seams }) {
  const ranges = loadRanges(out, pass, seams.plan);
  return solveWanted(ranges.situations.filter(({ name, cell }) => only === null || `${cell} ${name}`.includes(only)).flatMap((situation) => situation.flops.map(({ k, name }) => ({ situation, k, ...flopTask(situation, name, 'light') }))),
    { out, pass, seconds, threads, log, seams });
}
async function solveWanted(wanted, { out, pass, seconds, threads, log, seams }) {
  const started = performance.now();
  // (the draws first, one a situation, so that what there is after any piece is spread over the situations)
  wanted.sort((x, y) => x.k - y.k);
  // (a flop drawn twice is one solve)
  let left = new Set(wanted.filter((one) => readFlop(out, one) === null).map((one) => one.key)).size;
  log(`${pass}: ${wanted.length} flops, ${left} to solve`);
  for (const one of wanted) {
    if (readFlop(out, one) !== null) continue;
    if ((performance.now() - started) / 1000 + aboutSeconds(one) > seconds) { log(`out of time: ${left} left`); return left; }
    const at = performance.now();
    const { players, ...how } = await seams.solveFlop({ task: one.task, threads });
    const ms = Math.round(performance.now() - at);
    writeAtomic(flopFile(out, one.key), `${JSON.stringify({ task: one.task, ...how, threads, ms, players: players.map(({ facing, share }) => ({ facing: base64(facing), share: base64(share) })) })}\n`);
    left -= 1;
    log(`${one.situation.cell} ${one.situation.name} ${one.k}:${one.task.flop} ${how.iterations} iterations, gap ${(100 * how.gap).toFixed(2)}%, ${(ms / 1000).toFixed(1)} s`);
  }
  log(`${pass}: all ${wanted.length} flops are solved`);
  return 0;
}

// ---- every flop ------------------------------------------------------------------------------------------------------
/** The flops a pass leaves out of what it says something of: none, the calibration's, or those and the validation's. */
function leftOut(pass, { plan, population }) {
  if (PASSES[pass] === 'calibration') return [];
  const listed = CALIBRATION_FLOPS.map(flopNamed);
  return pass === 'reserve' ? [...new Set([...listed, ...drawnByValidation(plan, population)])] : listed;
}
const sumsKey = (ranges, without) => sha256Hex(canonicalJson({ code: measureCode(), ranges: ranges.situations.map((one) => one.ranges), without }));

async function makeSums({ out, pass, threads, log, seams }) {
  const ranges = loadRanges(out, pass, seams.plan);
  const without = leftOut(pass, seams);
  const at = performance.now();
  const population = seams.population(without);
  const sums = await everyFlop({ flops: population.flops, situations: ranges.situations.map((one) => one.ranges) }, threads);
  writeAtomic(path.join(out, pass, 'sums.json'), `${JSON.stringify({ key: sumsKey(ranges, without), total: population.total, sums: sums.map((two) => two.map(({ mass, terms }) => ({ mass: base64(mass), terms: base64(terms) }))) })}\n`);
  log(`${pass}: ${population.flops.length} flops for ${sums.length} situations, ${((performance.now() - at) / 1000).toFixed(0)} s`);
}
function loadSums(out, pass, ranges, seams) {
  const stored = readJson(path.join(out, pass, 'sums.json'));
  if (stored.key !== sumsKey(ranges, leftOut(pass, seams))) throw new Error('the sums are not of these ranges, or were made by other code');
  return { total: stored.total, sums: stored.sums.map((two) => two.map(({ mass, terms }) => ({ mass: doubles(mass), terms: doubles(terms) }))) };
}

// ---- the table -------------------------------------------------------------------------------------------------------
const counts = new Map();
const countOf = (name) => { if (counts.size === 0) for (const flop of flopClasses()) counts.set(flop.name, flop.count); return counts.get(name); };
const strengths = new Map();
const strengthNamed = (name, cards) => { if (!strengths.has(name)) strengths.set(name, strengthOf(cards)); return strengths.get(name); };

/** The solved flops of a situation as the estimates read them, per player: [[flop 0, flop 1, ...], [...]]; every planned one must be there. */
function solvedOf(out, situation, { tree = 'light', flops = situation.flops } = {}) {
  const players = Object.assign([[], []], { over: 0 }); // (`over`: how many of the draws are of a solve that stopped at the last check, above the gap it was to reach)
  for (const { k, name } of flops) {
    const stored = readFlop(out, flopTask(situation, name, tree));
    if (stored === null) throw new Error(`${situation.name}: flop ${k} (${name}) is not solved yet`);
    if (stored.gap > stored.task.stop.gap) players.over += 1;
    const cards = flopCards(name);
    const strength = strengthNamed(name, cards);
    const equities = equitiesOf(cards, [situation.ranges[1], situation.ranges[0]]);
    for (const p of [0, 1]) players[p].push({ count: countOf(name), ...stored.players[p], strength, equity: equities[p] });
  }
  return players;
}

let realPair = null;
/** The two-seat table as the fits read it. */
function pairOf() {
  if (realPair === null) {
    const { pair } = loadVerifiedPushFoldTables({ seats: 2 });
    const model = jointModel(2, { pair: pairSource(openAllin2(pair.bytes, pair.sha256)) }, { pair: pair.sha256 });
    realPair = { classes: HAND_CLASSES.length, W: model.pairW, E: model.pairE };
  }
  return realPair;
}
const COMBOS = Float64Array.from(HAND_CLASSES, (name) => comboCount(name) / 1326);
/**
 * What the solver would say of a situation's class shares with a table: two seats deal real cards, four and more are independent. Against the ranges the
 * flops were solved with, as the measured shares are: a rule is held to what was measured, not to the difference a floor makes (`against`: other
 * ranges; `real`: real cards whatever the seats).
 */
const productShares = (table, { seats, potType, band, ranges }, { against = ranges, real = false } = {}) => {
  if (seats === 3) throw new Error('no situation is of a table of three: its folded seat would weigh the deals');
  const row = (rel) => Float64Array.from({ length: HAND_CLASSES.length }, (_, c) => realization(table, 2, potType, band, RELS.indexOf(rel), c));
  return predictedShares('proportional', pairOf(), against, [row(0), row(1)], real || seats === 2 ? null : COMBOS);
};
/** What the rule of three-seat ends says of two seats with a table's three-seat rows (heads-up's, carried: DESIGN §14.3.5): how far carrying them goes wrong where it can be seen. */
const carriedShares = (table, { potType, band, ranges }) => {
  const row = (rel) => Float64Array.from({ length: HAND_CLASSES.length }, (_, c) => realization(table, 3, potType, band, RELS.indexOf(rel), c));
  return predictedShares('additive', pairOf(), ranges, [row(0), row(1)]);
};
const whole = (x, unit) => wholeOf(x * unit);
const tenThousandths = (rows) => rows.map((row) => row.map((x) => Math.round(x * 1e4)));

const all = () => true;
function fitTable({ out, pass, log, seams }) {
  if (!['p1', 'p2', 'p3'].includes(pass)) throw usage('a table is fitted to p1, p2 or p3');
  const ranges = loadRanges(out, pass, seams.plan);
  const { sums } = loadSums(out, pass, ranges, seams);
  const curves = [];
  const situations = ranges.situations.map((situation, s) => {
    const solved = solvedOf(out, situation);
    const own = solved.map(fitCurve);
    curves.push({ cell: situation.cell, group: situation.group, curves: own.map((curve) => Array.from(curve)) });
    const estimate = (use) => centred([0, 1].map((p) => calibrationShares(sums[s][p], solved[p].filter((_, k) => use(k)), use === all ? own[p] : undefined)), situation.ranges, sums[s]);
    const { shares, moved } = estimate(all);
    // (how far two halves of the flops disagree: half of that is about the noise of the whole)
    const halves = [estimate((k) => k % 2 === 0), estimate((k) => k % 2 === 1)];
    const noise = [0, 1].map((p) => Array.from(shares[p], (_, c) => whole((halves[0].shares[p][c] - halves[1].shares[p][c]) / 2, 1e4)));
    const { name, cell, group, why, seats, bb, ante, history, potType, band, pot, behind, reach, flops } = situation;
    return { name, cell, group, why, seats, bb, ante, history, potType, band, pot, behind, flops: flops.map((flop) => flop.name), over: solved.over, moved: whole(moved, 1e4), reach, ranges: tenThousandths(situation.ranges), shares: shares.map((row) => Array.from(row, (x) => whole(x, 1e4))), noise };
  });
  const measured = `${JSON.stringify({ schema: 1, pass, plan: ranges.plan, eqr: ranges.eqr, situations })}\n`;
  const curveText = `${JSON.stringify({ measured: sha256Hex(measured), curves })}\n`;
  const cells = cellsOf(pairOf(), situations);
  // (what it was made from is in the table, and so in its hash; the table is written last: with it the pass is whole)
  const table = { id: `v2-${pass}`, status: 'calibrated', cells, source: { measured: sha256Hex(measured), curves: sha256Hex(curveText), plan: ranges.plan, ranges: ranges.eqr, flops: CALIBRATION_FLOPS, tree: 'light', code: measureCode(), pass } };
  writeAtomic(path.join(out, pass, 'measured.json'), measured);
  writeAtomic(path.join(out, pass, 'curves.json'), curveText);
  writeAtomic(path.join(out, pass, 'table.json'), `${JSON.stringify(table)}\n`);
  const built = buildEqrTable(gridDefinition(table));
  onItsOwn(situations, built, log);
  log(`${path.join(out, pass, 'table.json')}: ${cells.length} cells, hash ${built.hash}, as v2 ${releaseHash(built)}`);
}

/** The hash a table has once it is the product's v2: the same definition by that name. What is judged is what is taken in. */
export const releaseHash = ({ definition }) => buildEqrTable({ ...definition, id: 'v2' }).hash;

/**
 * How a table does on what it was fitted to, and v1 beside it (DESIGN §14.3.6-4: whether a validation is worth its flops): { ratio (of the errors), bias
 * (the mean of its size) }, not rounded.
 */
function onItsOwn(situations, table, log = () => {}) {
  const rows = situations.map((one) => {
    const read = readSituation(one);
    const weights = dealWeights(pairOf(), read.reach);
    const [v1, mine] = [PRODUCT_EQR.v1(), table].map((table_) => {
      const m = productShares(table_, { ...one, ranges: read.ranges });
      let squared = 0;
      let bias = 0;
      for (const p of [0, 1]) for (let c = 0; c < m[p].length; c += 1) { const d = m[p][c] - read.shares[p][c]; squared += (weights[p][c] / 2) * d * d; if (p === 0) bias += weights[0][c] * d; }
      return { squared, bias };
    });
    log(`${one.cell} ${one.group.padEnd(4)} ${one.name}: v1 ${(100 * Math.sqrt(v1.squared)).toFixed(1)} (${(100 * v1.bias).toFixed(1)}), table ${(100 * Math.sqrt(mine.squared)).toFixed(1)} (${(100 * mine.bias).toFixed(1)}), moved ${(one.moved / 100).toFixed(2)}`);
    return { v1, mine };
  });
  const mean = (read) => rows.reduce((sum, row) => sum + read(row), 0) / rows.length;
  const ratio = Math.sqrt(mean((row) => row.mine.squared) / mean((row) => row.v1.squared));
  const bias = mean((row) => Math.abs(row.mine.bias));
  log(`all: v1 ${(100 * Math.sqrt(mean((row) => row.v1.squared))).toFixed(2)}, table ${(100 * Math.sqrt(mean((row) => row.mine.squared))).toFixed(2)} points, ratio ${ratio.toFixed(6)}; bias ${(100 * mean((row) => Math.abs(row.v1.bias))).toFixed(2)} and ${(100 * bias).toFixed(4)}`);
  return { ratio, bias };
}

// ---- the order of the passes -------------------------------------------------------------------------------------------
/** What a table was fitted to, as the folder holds it: { pass, measured, curves }. Files of another fit, or of another plan, are refused. */
function lineageOf(out, table, plan) {
  const { pass, measured, curves } = table.definition.source;
  const text = (name) => fs.readFileSync(path.join(out, pass, name), 'utf8');
  const [measuredText, curveText] = [text('measured.json'), text('curves.json')];
  if (sha256Hex(measuredText) !== measured || sha256Hex(curveText) !== curves || table.definition.source.plan !== plan.sha) throw new Error(`the files of ${pass} are not what ${table.id} was fitted to`);
  if (table.definition.source.code !== measureCode()) throw new Error(`${table.id} was fitted by other code: it is fitted again`);
  return { pass, measured: JSON.parse(measuredText), curves: JSON.parse(curveText).curves };
}
// (in whole numbers: combos times millionths, of 1326 millions in all)
const width = (row) => row.reduce((sum, x, c) => sum + x * comboCount(HAND_CLASSES[c]), 0);
const ALL_HANDS = 1326e6;
const MOVED = 0.05 * ALL_HANDS;
/** The most a calibration range moved between the ranges a table was fitted to and those solved with it (the check): of ALL_HANDS. */
function movedMost(out, table, plan, log = () => {}) {
  const check = loadRanges(out, 'check', plan);
  if (check.eqr.hash !== table.hash) throw usage('the check is not of this candidate');
  const { measured } = lineageOf(out, table, plan);
  let most = 0;
  check.situations.forEach((one, s) => {
    const before = measured.situations[s];
    if (before.name !== one.name) throw new Error('the check is not of the calibration');
    for (const p of [0, 1]) most = Math.max(most, Math.abs(width(one.reach[p]) - width(before.reach[p])));
  });
  log(`the most a range moved: ${((100 * most) / ALL_HANDS).toFixed(4)} points of all hands`);
  return most;
}
const openedFile = (out, pass) => path.join(out, pass, 'opened.json');
/** What a validation is opened for: the candidate, by the hash it has as v2, and the code that solves, estimates and judges. */
export const openedAs = (table) => ({ candidate: releaseHash(table), code: measureCode() });
/** Whether a pass is open for this candidate and this code: false when it was never opened; opened for another is refused. */
function isOpen(out, pass, table) {
  const file = openedFile(out, pass);
  if (!fs.existsSync(file)) return false;
  const [before, mine] = [readJson(file), openedAs(table)];
  if (before.candidate !== mine.candidate) throw usage(`the ${pass} was opened for another candidate (${before.candidate}): it is no test of this one (ask)`);
  if (before.code !== mine.code) throw usage(`the ${pass} was opened with other code (ask)`);
  return true;
}
/**
 * Opens the validation (or the reserve) for a candidate, or goes on with it. A validation is opened for a candidate that does well enough on what it was
 * fitted to and whose ranges stand still, and for that one alone: what it draws is seen from then on. The reserve is for a candidate that was made
 * after it.
 */
function openOnce(out, pass, table, plan, log) {
  if (isOpen(out, pass, table)) return;
  const { pass: fitted, measured } = lineageOf(out, table, plan);
  const { ratio, bias } = onItsOwn(measured.situations, table);
  if (!mayBeValidated({ ratio, bias })) throw usage(`on what it was fitted to ${table.id} has ${ratio} of v1's error and a bias of ${bias}: the ${pass} is not opened (ask)`);
  const most = movedMost(out, table, plan);
  if (most > MOVED) throw usage(`a range moved by ${(100 * most) / ALL_HANDS} points on ${table.id}: ${fitted === 'p2' ? 'p3 comes first' : `the ${pass} is not opened (ask)`}`);
  if (pass === 'reserve') {
    const judged = path.join(out, 'validation', 'validation.json');
    if (!fs.existsSync(judged)) throw usage('the reserve is for a candidate made after a validation: there is none');
    if (readJson(judged).candidate.release === releaseHash(table)) throw usage('the reserve is for a candidate made after the validation: this one was validated');
  }
  writeAtomic(openedFile(out, pass), `${JSON.stringify(openedAs(table))}\n`);
  log(`the ${pass} is opened for ${table.id}: ratio ${ratio}, bias ${bias}, ranges moved by ${(100 * most) / ALL_HANDS} points at the most`);
}

// ---- the verdict -----------------------------------------------------------------------------------------------------
function judge({ out, pass, table: tableName, log, seams }) {
  if (pass !== 'validation' && pass !== 'reserve') throw usage('a verdict is of the validation or the reserve');
  const { plan } = seams;
  const ranges = loadRanges(out, pass, plan);
  const { table } = tableNamed(tableName);
  if (ranges.eqr.hash !== table.hash) throw new Error('the ranges of the validation were not solved with the candidate');
  if (!isOpen(out, pass, table)) throw usage(`the ${pass} was not opened for ${table.id}: its ranges come first`);
  // (the curves are those of the candidate's own fit: another fit's are refused)
  const { curves } = lineageOf(out, table, plan);
  const { sums, total } = loadSums(out, pass, ranges, seams);
  const situations = ranges.situations.map((situation, s) => {
    // (the curve of the calibration's first situation of the same cell and group, or of the cell: it has seen none of these flops)
    const curve = (curves.find((one) => one.cell === situation.cell && one.group === situation.group) ?? curves.find((one) => one.cell === situation.cell)).curves;
    const solved = solvedOf(out, situation);
    const draws = situation.flops.map((_, k) => centred([0, 1].map((p) => drawnShares(sums[s][p], total, solved[p][k], curve[p])), situation.ranges, sums[s]));
    const { name, cell, group, why, seats, bb, ante, history, potType, band, pot, behind, reach, flops } = situation;
    log(`${cell} ${group} ${name}: ${flops.length} draws`);
    return { name, cell, group, why, seats, bb, ante, history, potType, band, pot, behind, reach, ranges: tenThousandths(situation.ranges), flops: flops.map((flop) => flop.name), over: solved.over,
      moved: draws.map(({ moved }) => whole(moved, 1e6)), draws: draws.map(({ shares }) => shares.map((row) => Array.from(row, (x) => whole(x, 1e6)))) };
  });
  const stored = { schema: 1, pass, plan: plan.sha, candidate: { id: table.id, hash: table.hash, release: releaseHash(table) }, situations };
  const verdict = verdictOf(stored, table, plan, seams);
  const report = reportOf(stored, table, verdict);
  writeAtomic(path.join(out, pass, 'validation.json'), `${JSON.stringify({ ...stored, verdict, report })}\n`);
  for (const row of verdict.rows) log(`${row.name}: v1 ${toldPoints({ squared: row.v1, se: row.se.v1 })}, candidate ${toldPoints({ squared: row.candidate, se: row.se.candidate })}, bias ${points(row.biasV1)} and ${points(row.bias)}`);
  for (const cell of report.cells) log(`${cell.cell} (${cell.situations}): v1 ${toldPoints(cell.v1)}, candidate ${toldPoints(cell.candidate)}`);
  log(`conditions ${verdict.conditions.join(' ')}: ${verdict.adopted ? 'adopted' : 'not adopted'}; v1 ${toldPoints(verdict.v1)}, candidate ${toldPoints(verdict.candidate)}, bias ${points(verdict.bias.mean)} (most ${points(verdict.bias.most)}), wins ${verdict.wins} of ${verdict.plain}; ${report.flops} different flops, ${report.over} draws of a solve that stopped above its gap`);
}
const points = (x) => (x / UNIT * 100).toFixed(2);
/** An error in words, as toldError has it: a squared error below 0 is no number of points. */
const toldPoints = (error) => { const { kind, rms } = toldError(error); return kind === 'unresolved' ? 'not told from noise' : `${kind === 'about' ? '' : '<= '}${(100 * rms).toFixed(1)}`; };

/** A stored validation as the statistics read it: per situation its draws and weights, and the ranges the predictions are made of. */
function readValidation(stored) {
  return stored.situations.map((one) => {
    const { reach, ranges } = readSituation({ reach: one.reach, ranges: one.ranges, shares: [] });
    return { ...one, reach, ranges, weights: dealWeights(pairOf(), reach) };
  });
}
/** Whether a stored validation is the plan's, whole: its situations, and of each its cell and every flop in the order of the draws. */
function checkPlanned(stored, plan, population) {
  const list = plan[stored.pass];
  if (stored.plan !== plan.sha || stored.situations.length !== list.length) throw new Error('the validation is not of this plan');
  const used = stored.pass === 'reserve' ? drawnByValidation(plan, population) : [];
  list.forEach((situation, s) => {
    const one = stored.situations[s];
    const drawn = flopsOf(situation, stored.pass, { used, population }).map(({ name }) => name);
    if (one.name !== situationName(situation) || `${POT_TYPES[one.potType]}/b${one.band}` !== situation.cell || one.flops.join() !== drawn.join() || one.draws.length !== drawn.length) throw new Error(`${situationName(situation)}: not the planned situation, or not its draws`);
  });
}

/** The verdict on a stored validation, from its whole numbers alone. `table`: the candidate, by its own name or as the product's v2. */
export function verdictOf(stored, table, plan, { population = flopPopulation } = {}) {
  if (stored.candidate.release !== releaseHash(table)) throw new Error('the validation is of another table');
  checkPlanned(stored, plan, population);
  const v1 = PRODUCT_EQR.v1();
  return validationVerdict(readValidation(stored).map((one) => ({ name: one.name, draws: one.draws, weights: one.weights, v1: productShares(v1, one), candidate: productShares(table, one) })), { situations: plan[stored.pass].map(situationName), draws: 8 });
}

const STRONG = 970_000; // (millionths) a measured share the two-seat rule comes near to only at its bounds
/**
 * What the table of errors says besides the verdict (DESIGN §14.3.6; whole UNITs): per situation the errors of both tables when real cards are dealt whatever
 * the seats and when they are said against the reach itself, without the floor of the flop solves; the deals of the classes that were measured above
 * STRONG of the pot and their part of the errors; the error of the three-seat rows by their own rule; and the draw that stands furthest from its situation's
 * mean. Per cell the means over its situations, and how many different flops were drawn. No part of it decides anything.
 */
export function reportOf(stored, table, verdict) {
  const v1 = PRODUCT_EQR.v1();
  const situations = readValidation(stored).map((one) => {
    const both = (how, part = null) => ({ v1: errorOf(productShares(v1, one, how), one, part), candidate: errorOf(productShares(table, one, how), one, part) });
    const strong = [0, 1].map((p) => one.draws[0][p].map((_, c) => one.draws.reduce((sum, shares) => sum + shares[p][c], 0) > STRONG * one.draws.length));
    const deals = strong.reduce((sum, row, p) => sum + row.reduce((part, is, c) => part + (is ? one.weights[p][c] / 2 : 0), 0), 0);
    const widest = widestDraw(one);
    return { name: one.name, realCards: both({ real: true }), withoutFloor: both({ against: one.reach }), strong: { deals: whole(deals, 1e6), ...both({}, strong) }, carried: errorOf(carriedShares(table, one), one), widest: { ...widest, flop: one.flops[widest.k] } };
  });
  const mean = (list) => ({ squared: wholeOf(list.reduce((sum, { squared }) => sum + squared, 0) / list.length), se: wholeOf(Math.sqrt(list.reduce((sum, { se }) => sum + se * se, 0)) / list.length) });
  const cells = [...new Set(stored.situations.map(({ cell }) => cell))].map((cell) => {
    const of = (list) => list.filter((_, s) => stored.situations[s].cell === cell);
    const [rows, more] = [of(verdict.rows), of(situations)];
    const both = (read) => ({ v1: mean(more.map((one) => read(one).v1)), candidate: mean(more.map((one) => read(one).candidate)) });
    const size = (key) => wholeOf(rows.reduce((sum, row) => sum + Math.abs(row[key]), 0) / rows.length);
    return { cell, situations: rows.length, v1: mean(rows.map((row) => ({ squared: row.v1, se: row.se.v1 }))), candidate: mean(rows.map((row) => ({ squared: row.candidate, se: row.se.candidate }))),
      bias: { v1: size('biasV1'), candidate: size('bias') }, realCards: both((one) => one.realCards), withoutFloor: both((one) => one.withoutFloor),
      strong: { deals: wholeOf(more.reduce((sum, one) => sum + one.strong.deals, 0) / more.length), ...both((one) => one.strong) }, carried: mean(more.map((one) => one.carried)) };
  });
  return { situations, cells, flops: new Set(stored.situations.flatMap(({ flops }) => flops)).size, over: stored.situations.reduce((sum, { over }) => sum + over, 0) };
}

// ---- another tree --------------------------------------------------------------------------------------------------------
const TREE_CELLS = Object.freeze(['4bet/b2', '3bet/b2']);
/** The first situation of the two small cells, each on four of its flops, solved on the standard tree too, and how far its class shares move: a limit that is told, not a rule. */
async function otherTree({ out, pass, seconds, threads, log, seams }) {
  if (pass !== 'p2' && pass !== 'p3') throw usage('the trees are of p2 or p3');
  const ranges = loadRanges(out, pass, seams.plan);
  const chosen = TREE_CELLS.map((cell) => ranges.situations.find((one) => one.cell === cell)).map((situation) => ({ situation, flops: situation.flops.length === 8 ? situation.flops.filter(({ k }) => k % 2 === 0) : situation.flops }));
  const wanted = (tree) => chosen.flatMap(({ situation, flops }) => flops.map(({ k, name }) => ({ situation, k, ...flopTask(situation, name, tree) })));
  const left = await solveWanted([...wanted('light'), ...wanted('standard')], { out, pass, seconds, threads, log, seams });
  if (left > 0) return left;
  const rows = chosen.map(({ situation, flops }) => {
    const weights = dealWeights(pairOf(), situation.reach.map((row) => row.map((x) => x / 1e6)));
    const [light, standard] = ['light', 'standard'].map((tree) => solvedOf(out, situation, { tree, flops }).map((solved) => {
      const taken = new Float64Array(HAND_CLASSES.length);
      const met = new Float64Array(HAND_CLASSES.length);
      for (const { count, facing, share } of solved) for (let h = 0; h < HANDS; h += 1) if (facing[h] > 0) { taken[handClass(h)] += count * facing[h] * share[h]; met[handClass(h)] += count * facing[h]; }
      return taken.map((x, c) => (met[c] > 0 ? x / met[c] : NaN));
    }));
    let squared = 0;
    let counted = 0;
    let first = 0;
    for (const p of [0, 1]) for (let c = 0; c < HAND_CLASSES.length; c += 1) { const d = standard[p][c] - light[p][c]; if (!Number.isNaN(d)) { squared += (weights[p][c] / 2) * d * d; counted += weights[p][c] / 2; if (p === 0) first += weights[0][c] * d; } }
    log(`${situation.cell} ${situation.name}: the standard tree moves the shares by ${(100 * Math.sqrt(squared / counted)).toFixed(2)} points (RMS over ${(100 * counted).toFixed(1)}% of the deals), the range out of position by ${(100 * first).toFixed(2)}`);
    return { name: situation.name, cell: situation.cell, flops: flops.map(({ name }) => name), squared: whole(squared / counted, UNIT), deals: whole(counted, 1e6), first: whole(first, UNIT) };
  });
  writeAtomic(path.join(out, pass, 'trees.json'), `${JSON.stringify({ schema: 1, pass, plan: ranges.plan, eqr: ranges.eqr, situations: rows })}\n`);
  return 0;
}

// ---- the command line -------------------------------------------------------------------------------------------------
/** `seams` (tests): another `plan` ({ sha, calibration, validation, reserve }), `solveFlop`, `startPreflop` (the preflop solver), or `population` of flops. */
export async function main(argv, { log = (line) => process.stdout.write(`${line}\n`), plan = null, solveFlop: solve = solveFlop, startPreflop = startPreflopSolve, population = flopPopulation } = {}) {
  const [command, ...rest] = argv;
  const options = { out: null, pass: null, table: 'v1', tables: null, threads: '5', seconds: 'Infinity', only: null };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '');
    if (!rest[i]?.startsWith('--') || !Object.hasOwn(options, key) || rest[i + 1] === undefined) throw usage(`unknown option ${rest[i]}`);
    options[key] = rest[i + 1];
  }
  if (options.out === null || !path.isAbsolute(options.out)) throw usage('--out is the absolute path of a folder');
  if (!Object.hasOwn(PASSES, options.pass)) throw usage(`--pass is one of ${Object.keys(PASSES).join(', ')}`);
  const threads = Number(options.threads);
  if (!Number.isInteger(threads) || threads < 1 || threads > 16) throw usage('--threads is a whole number from 1 to 16');
  const seams = { plan: plan ?? loadPlan(), solveFlop: solve, startPreflop, population };
  const seconds = Number(options.seconds);
  if (!(seconds > 0)) throw usage('--seconds is more than nothing');
  if (command === 'ranges') return preflopRanges({ out: options.out, pass: options.pass, table: options.table, tablesDir: options.tables, threads, log, seams });
  if (command === 'flops') return solveFlops({ out: options.out, pass: options.pass, seconds, only: options.only, threads, log, seams });
  if (command === 'trees') return otherTree({ out: options.out, pass: options.pass, seconds, threads, log, seams });
  if (command === 'sums') return makeSums({ out: options.out, pass: options.pass, threads, log, seams });
  if (command === 'fit') return fitTable({ out: options.out, pass: options.pass, log, seams });
  if (command === 'verdict') return judge({ out: options.out, pass: options.pass, table: options.table, log, seams });
  throw usage('the commands are ranges, flops, sums, fit, trees and verdict');
}

if (isMainThread && process.argv[1] !== undefined && path.resolve(process.argv[1]) === SELF) {
  main(process.argv.slice(2)).catch((error) => { process.stderr.write(`${error.stack ?? error.message}\n`); process.exitCode = error.exitCode ?? 1; });
}
