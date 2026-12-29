// The runs behind a calibrated EQR table (#498 PR-C2, DESIGN §14.3 and §14.5): it solves the preflop games of a pass, solves flops with the ranges they end in,
// chooses the form of the table on the second pass, and makes the table and its verdict from what they give. A development tool: no service, page or test
// starts it, it reads no store, and all it writes is under the folder it is given.
//
// What came of it: no table was adopted, and the product's is v1. The fourth table had 0.49 of v1's error on what it was fitted to, but the ranges solved with
// it were not those it was fitted to (one moved by 11.2 points of all hands; 5 is the limit), so the validation was not opened: neither it nor the reserve has
// been looked at. tools/eqr-v2/ has the plan, the choice of the form and that outcome (result.json, with v1's errors). It was made by the code of the commit
// that result.json names. A solved flop is read again while the code of the solve is what it was (`solveCode`, in its name); ranges, sums and tables only by the
// copy of the tool that made them (`measureCode`), but for a second pass that is handed over by name (`take`, HANDED). A calibration that goes on from here is
// registered anew.
//
//   node tools/calibrate-eqr.js take    --out DIR --from OLD        the second pass, from the folder of the older copy of this tool that made it
//   node tools/calibrate-eqr.js forms   --out DIR                   DIR/p2/halves.json and form.json: which form, and whether to go on. Once
//   node tools/calibrate-eqr.js ranges  --out DIR --pass P [--tables DIR]
//   node tools/calibrate-eqr.js flops   --out DIR --pass P [--seconds N] [--only TEXT]
//   node tools/calibrate-eqr.js sums    --out DIR --pass P          what the curve needs of every flop, on --threads threads
//   node tools/calibrate-eqr.js fit     --out DIR --pass p2|p3|p4   DIR/P/measured.json, curves.json and, last, table.json
//   node tools/calibrate-eqr.js open    --out DIR --pass validation|reserve    DIR/opening-P.json, which is committed as tools/eqr-v2/opening.json
//   node tools/calibrate-eqr.js verdict --out DIR --pass validation|reserve    DIR/P/validation.json
//   node tools/calibrate-eqr.js trees   --out DIR --pass p3|p4 [--seconds N]   DIR/P/trees.json: two situations of the pass the validation was opened
//                                                                   for, on the standard tree as well
//
//   passes: p2, p3, p4 (calibration), check (the calibration's ranges on the candidate), validation, reserve, fourbet (opened with the validation; reported,
//   and in no verdict: `verdict --pass fourbet` writes DIR/fourbet/fourbet.json)
//   --tables: the folder that holds allin3-v1.bin (default: the solver cache)    --threads: the workers of a solve (default 5)
//
// The order is DESIGN §14.5.6's and is held to, and with it which table a pass is solved with: p2 is taken over; `sums` and `forms` of p2, `fit` p2; p3 on
// the table of p2, and only if form.json says to go on (it is worked out again first); `check` on the candidate, the table of p3; p4 on the table of p3, only
// when the check finds a range moved, and then the check again, on the candidate it makes; `open`; the validation. The validation's games are not solved
// before the candidate has done well enough on what it was fitted to and its ranges stand still.
//
// The form did not pass its own conditions: of four, one failed (the largest bias of a situation, less its noise, is 8.4 points of the pot where 5 is the
// limit; the situation is of a four-bet pot, a cell the validation has none of). The third pass was opened all the same, by a ruling made after the scores
// were seen (RULED). form.json says what it said. What the validation is of, its flops and its conditions are as they were; the four-bet pots it says
// nothing of are measured beside it on flops of their own (FOURBET).
//
// A validation is opened once. That is so because the opening is registered outside this machine's folders before the validation starts, not because the
// tool sees to it: what the tool refuses is a mistake. The four commands of a validation do nothing unless this copy of the code has the opening record and
// the plan, the code, form.json, the candidate and its curves are the ones it names. Whether the record was committed, or another was opened elsewhere,
// the tool does not know.
//
// From the second pass's ranges to the verdict a measurement is made by one frozen copy of the code: sums, halves, tables and ranges say which code made
// them (`measureCode`) and are refused by any other. Only the solved flops outlive a change of the rest.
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
import { dealWeights, readSituation } from '../training/preflop-solver/eqr-fit.js';
import { chooseForm, endOfHistory, groupsOf, sharesBy } from '../training/preflop-solver/eqr-forms.js';
import { effectsOfForm } from '../training/preflop-solver/eqr-offset-fit.js';
import { UNIT, errorOf, mayBeValidated, toldError, validationVerdict, wholeOf, widestDraw } from '../training/preflop-solver/eqr-verdict.js';
import { POT_TYPES, PRODUCT_EQR, RELS, buildEqrTable, offsetDefinition, realization, sprBand } from '../training/preflop-solver/eqr.js';
import { HAND_CLASSES, cardStr, comboCount } from '../shared/poker-eval.js';
import { digestOf, flopTask, solveCode, solveFlop } from './eqr-flop-solve.js';
import { everyFlop } from './eqr-flop-sums.js';
import { startPreflopSolve } from './lab-solver-preflop.js';
import { loadVerifiedPushFoldTables } from './pushfold-tables.js';
import { solverMemory } from './solver-resources.js';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const PLAN_FILE = path.join(ROOT, 'tools/eqr-v2/plan.json');
const OPENING_FILE = path.join(ROOT, 'tools/eqr-v2/opening.json');
/**
 * The second pass as the older copy of this tool left it (DESIGN §14.5.6): the sha256 of its ranges.json, and the digest of the code its flops were solved by,
 * which is in their names. (Of the files that digest is of, those that changed since then are read by no flop solve; `take` solves one again to see it.)
 */
export const HANDED = Object.freeze({ ranges: 'e7725152aa9d1e3d8b04963a29648ce84072611fd3e9b0fb3b6022a1504d1695', solves: 'd11ee2304e223138b45bdd34a8d3ff2f0f05116be5a75ed099f36cdb9fad91b6' });
/** The first eight flops of the list issue 577 drew up to stand for all of them (its draft of 2026-12-28), copied: the calibration's flops. */
export const CALIBRATION_FLOPS = Object.freeze(['Jc8c4d', '9c7d3h', 'AcQdTc', 'Kc4d4h', 'Qc5d2d', 'AcTd5h', 'JcJd7c', 'KcTd5c']);
/**
 * The choice of the form that goes on although form.json says not to: the sha256 of that form.json, the code that made it, and why. Any other form.json is
 * held to what it says.
 */
export const RULED = Object.freeze({ form: '36a471bc1e3ef8ae73052b935f9dc607e52904a799ec1ac6cffdd4cec3ac1a6c', code: '03fe202832ba450f06a0358d06e984eef158d0a32a4de3d2928a06342791269e',
  failed: 'the bias is above its limits: 8.4 points of the pot in one situation of a four-bet pot (4bet/b2, 6|100|100|0f 1r230 2f 3f 4r920 5f 1r2116 4c), a cell the validation has none of; the limit is 5',
  ruling: '2026-12-29, after the scores were seen: the third pass is opened as an exception of this one condition; the validation decides as it was to decide, and any later condition that fails ends it' });
/**
 * The two four-bet pots that are measured beside the validation, on flops drawn as its are (`eqr-v2|fourbet|<situation>|<k>`). Of the validation's games,
 * solved on table v1, the ends of a four-bet pot with two seats that are reached in a hundredth of a percent of hands or more (there are four); of those whose
 * last raiser is in position, and of those whose is not, the one whose `eqr-v2|fourbet|<situation>` has the smallest sha256. No flop solve was looked at.
 */
export const FOURBET = Object.freeze([
  { seats: 4, bb: 80, ante: 100, history: '0f 1r230 2r920 3r2116 1f 2c', cell: '4bet/b2', group: '3IP', why: 'drawn', index: 0, boards: 8 },
  { seats: 4, bb: 80, ante: 100, history: '0r230 1r690 2r1587 3f 0f 1c', cell: '4bet/b2', group: '3OOP', why: 'drawn', index: 1, boards: 8 },
].map((one) => Object.freeze(one)));
const PASSES = Object.freeze({ p2: 'calibration', p3: 'calibration', p4: 'calibration', check: 'calibration', validation: 'validation', reserve: 'reserve', fourbet: 'fourbet' });
const FITTED = Object.freeze(['p2', 'p3', 'p4']);

const usage = (message) => Object.assign(new Error(message), { exitCode: 2 });
const readText = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(readText(file));
const json = (value) => `${JSON.stringify(value)}\n`;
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
 * hashes the all-in tables are held to. (The plan is held to its own, and the opening record is no code: it is made after what it names.)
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
/** The situations of a pass. */
const listOf = (pass, plan) => (pass === 'fourbet' ? plan.fourbet ?? FOURBET : plan[PASSES[pass]]);
const flopCards = (name) => canonicalFlop([name.slice(0, 2), name.slice(2, 4), name.slice(4, 6)]);
const flopNamed = (name) => flopCards(name).map(cardStr).join('');

/**
 * The flops a situation is solved on in a pass, as `{ k, name }` (canonical names). A calibration takes the listed flops: all eight, or every other
 * one of them for a situation of a cell with three or more. A validation, and what is measured beside it, draws eight from the flops the calibration did not
 * take, the reserve from those neither took (`used`: what the validation drew).
 */
export function flopsOf(situation, pass, { used = [], population = flopPopulation } = {}) {
  const listed = CALIBRATION_FLOPS.map(flopNamed);
  if (PASSES[pass] === 'calibration') {
    const from = situation.index;
    const steps = situation.boards === 8 ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 2, 4, 6];
    return steps.map((step, k) => ({ k, name: listed[(from + step) % 8] }));
  }
  const from = population(pass === 'reserve' ? [...new Set([...listed, ...used])] : listed);
  return Array.from({ length: 8 }, (_, k) => ({ k, name: drawFlop(`eqr-v2|${pass}|${situationName(situation)}|${k}`, from).name }));
}
/** Every flop the validation draws (what the reserve leaves out). */
export const drawnByValidation = (plan, population = flopPopulation) => plan.validation.flatMap((situation) => flopsOf(situation, 'validation', { population }).map(({ name }) => name));

// ---- the preflop games ----------------------------------------------------------------------------------------------
async function preflopRanges({ out, pass, tablesDir, threads, log, seams }) {
  const { plan, population } = seams;
  if (pass === 'p2') throw usage('the ranges of p2 are taken over (take)');
  let moved = null;
  if (pass === 'p3') {
    const { proceed, why } = formOf(out, seams, { again: true, log });
    if (!proceed) throw usage(`the measurement does not go on: ${why.join('; ')} (ask)`);
  } else if (pass === 'p4') {
    // (why there is a fourth pass stays with its ranges: the check is the next candidate's by then)
    moved = movedMost(out, 'p3', seams);
    if (moved <= MOVED) throw usage('p4 is for a candidate whose ranges moved: those of p3 stand still');
  }
  const { table } = solvedWith(out, pass, seams);
  const list = listOf(pass, plan);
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
    const { spec, tables } = resolveSpec({ schema: SPEC_SCHEMA, seats, stacks: new Array(seats).fill(bb * 100), ante, eqr: table.id }, { eqrTable: table });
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
      found.set(situationName(situation), { pot: end.pot, behind: end.behind, potType: end.potType, band: sprBand(end.behind, end.pot), reach: end.seats.map((seat) => Array.from(reach[seat], (x) => Math.round(x * 1e6))), ranges: end.seats.map((seat) => solveRange(reach[seat])) });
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
  writeAtomic(file, json({ schema: 1, pass, plan: plan.sha, code: measureCode(), eqr, ...(moved === null ? {} : { moved }), situations }));
  log(`${file}: ${situations.length} situations on table ${eqr.id}`);
  if (pass === 'check') movedMost(out, candidateOf(out), seams, log);
}

/**
 * The ranges of a pass, checked against the plan and the code, and `solves`: the code whose flop solves are read with them. Those of p2 are the ones that
 * were taken over, whatever code made them.
 */
export function loadRanges(out, pass, { plan, handed = HANDED }) {
  const text = readText(path.join(out, pass, 'ranges.json'));
  const ranges = JSON.parse(text);
  if (ranges.schema !== 1 || ranges.pass !== pass || ranges.plan !== plan.sha) throw new Error('the ranges are not of this plan');
  if (pass === 'p2') {
    if (sha256Hex(text) !== handed.ranges) throw new Error('the ranges of p2 are not the ones that were handed over');
    const taken = readJson(path.join(out, 'p2', 'taken.json'));
    if (taken.ranges !== handed.ranges || taken.solves !== handed.solves || taken.code !== solveCode()) throw new Error('p2 was taken over by other code: it is taken over again');
    return { ...ranges, solves: handed.solves };
  }
  if (ranges.code !== measureCode()) throw new Error(`the ranges of ${pass} were made by other code: they are made again`);
  return { ...ranges, solves: solveCode() };
}
/** The table the ranges of a pass are solved with, as lineageOf has it (of a validation, if it is open). */
function solvedWith(out, pass, seams) {
  if (PASSES[pass] !== 'calibration') return openedFor(out, pass, seams);
  return lineageOf(out, pass === 'p3' ? 'p2' : pass === 'p4' ? 'p3' : candidateOf(out), seams);
}
/** The ranges of a pass as what comes after them reads them: solved with the table they are to be solved with, and no other. */
function rangesOf(out, pass, seams) {
  const table = pass === 'p2' ? null : solvedWith(out, pass, seams).table;
  const ranges = loadRanges(out, pass, seams);
  if (table !== null && ranges.eqr.hash !== table.hash) throw new Error(`the ranges of ${pass} were not solved with ${table.id} as it is: they are made again`);
  return ranges;
}

// ---- the flops --------------------------------------------------------------------------------------------------------
const flopFile = (out, key) => path.join(out, 'flops', `${key}.json`);
/** The task of a flop and its name, as `code` would have solved it (flopTask's own is this code's). */
export function taskBy(code, situation, flop, tree = 'light') {
  const task = { ...flopTask(situation, flop, tree).task, code };
  return { task, key: sha256Hex(canonicalJson(task)).slice(0, 32) };
}
const stored64 = (players) => players.map(({ facing, share }) => ({ facing: base64(facing), share: base64(share) }));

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
  if (pass === 'p2') throw usage('the flops of p2 are taken over (take)');
  const ranges = rangesOf(out, pass, seams);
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
    writeAtomic(flopFile(out, one.key), `${JSON.stringify({ task: one.task, ...how, threads, ms, players: stored64(players) })}\n`);
    left -= 1;
    log(`${one.situation.cell} ${one.situation.name} ${one.k}:${one.task.flop} ${how.iterations} iterations, gap ${(100 * how.gap).toFixed(2)}%, ${(ms / 1000).toFixed(1)} s`);
  }
  log(`${pass}: all ${wanted.length} flops are solved`);
  return 0;
}

/**
 * Takes the second pass over from the folder of the older copy of this tool: its ranges, which are the ones named in HANDED, and every flop solve they need,
 * each under the name it has by its task. One of them, of the smallest pot for its stacks, is solved again by this code and has to be the same to the last bit.
 */
async function takeOver({ out, from, threads, log, seams }) {
  const { plan, handed = HANDED } = seams;
  if (from === null || !path.isAbsolute(from) || path.resolve(from) === path.resolve(out)) throw usage('--from is the absolute path of another folder');
  for (const trace of ['validation', 'reserve', 'opened.json']) if (fs.existsSync(path.join(from, trace))) throw usage(`${from} has a ${trace}: what was seen of it is no part of a calibration (ask)`);
  const text = readText(path.join(from, 'p2', 'ranges.json'));
  if (sha256Hex(text) !== handed.ranges) throw new Error('the ranges of p2 are not the ones that were handed over');
  const ranges = JSON.parse(text);
  if (ranges.plan !== plan.sha || ranges.situations.map(({ name }) => name).join() !== plan.calibration.map(situationName).join()) throw new Error('the ranges are not of this plan');
  const wanted = ranges.situations.flatMap((situation) => situation.flops.map(({ k, name }) => ({ situation, k, flop: name, ...taskBy(handed.solves, situation, name) })));
  for (const one of wanted) if (readFlop(from, one) === null) throw new Error(`${one.situation.name}: flop ${one.k} (${one.flop}) is not among the solves`);
  const [small] = [...wanted].sort((x, y) => x.situation.behind / x.situation.pot - y.situation.behind / y.situation.pot || x.k - y.k);
  const kept = readJson(flopFile(from, small.key));
  const again = await seams.solveFlop({ task: taskBy(solveCode(), small.situation, small.flop).task, threads });
  if (JSON.stringify([again.iterations, again.gap, stored64(again.players)]) !== JSON.stringify([kept.iterations, kept.gap, kept.players])) throw new Error(`${small.situation.name} ${small.flop}: solved again it is another: nothing is taken over`);
  for (const { key } of wanted) writeAtomic(flopFile(out, key), readText(flopFile(from, key)));
  writeAtomic(path.join(out, 'p2', 'ranges.json'), text);
  const flops = new Set(wanted.map(({ key }) => key)).size;
  writeAtomic(path.join(out, 'p2', 'taken.json'), json({ schema: 1, ranges: handed.ranges, solves: handed.solves, code: solveCode(), flops, again: { situation: small.situation.name, flop: small.flop, key: small.key } }));
  log(`p2: ${ranges.situations.length} situations and ${flops} flops are taken over; ${small.situation.name} on ${small.flop}, solved again, is the same to the last bit`);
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
  const ranges = rangesOf(out, pass, seams);
  const without = leftOut(pass, seams);
  const at = performance.now();
  const population = seams.population(without);
  const sums = await seams.addUp({ flops: population.flops, situations: ranges.situations.map((one) => one.ranges) }, threads);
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

/** The solved flops of a situation as the estimates read them, per player: [[flop 0, flop 1, ...], [...]]; every planned one must be there. `solves`: the code that solved them. */
function solvedOf(out, situation, solves, { tree = 'light', flops = situation.flops } = {}) {
  const players = Object.assign([[], []], { over: 0 }); // (`over`: how many of the draws are of a solve that stopped at the last check, above the gap it was to reach)
  for (const { k, name } of flops) {
    const stored = readFlop(out, taskBy(solves, situation, name, tree));
    if (stored === null) throw new Error(`${situation.name}: flop ${k} (${name}) is not solved yet`);
    if (stored.gap > stored.task.stop.gap) players.over += 1;
    const cards = flopCards(name);
    const strength = strengthNamed(name, cards);
    const equities = equitiesOf(cards, [situation.ranges[1], situation.ranges[0]]);
    for (const p of [0, 1]) players[p].push({ count: countOf(name), ...stored.players[p], strength, equity: equities[p] });
  }
  return players;
}

let held = null;
/** The product's own arrays: the two-seat table as the fits read it, and what a solve of two seats and one of four and more read. */
function cards() {
  if (held === null) {
    const { pair } = loadVerifiedPushFoldTables({ seats: 2 });
    const table = openAllin2(pair.bytes, pair.sha256);
    const joint = jointModel(2, { pair: pairSource(table) }, { pair: pair.sha256 });
    const apart = independentModel(modelSnapshot(buildIndependentModel({ pairTable: table }), false));
    held = { pair: { classes: HAND_CLASSES.length, W: joint.pairW, E: joint.pairE, combos: Float64Array.from(HAND_CLASSES, (name) => comboCount(name) / 1326) },
      models: { two: { W: joint.pairW, E: joint.pairE }, more: { m: apart.m, E: apart.pairE } } };
  }
  return held;
}
const pairOf = () => cards().pair;
const rowsOf = (table, { potType, band }) => [0, 1].map((rel) => Float64Array.from({ length: HAND_CLASSES.length }, (_, c) => realization(table, 2, potType, band, RELS.indexOf(rel), c)));
/**
 * What the solver would say of a situation's class shares with a table, { shares, floor (the part of the deals at which a class gave the pot up) }: two seats
 * deal real cards, four and more are independent. Against the ranges the flops were solved with, as the measured shares are: a rule is held to what was
 * measured, not to the difference a floor makes (`against`: other ranges; `real`: real cards whatever the seats).
 */
const said = (table, one, { against = one.ranges, real } = {}) => {
  if (one.seats === 3) throw new Error('no situation is of a table of three: its folded seat would weigh the deals');
  return sharesBy(table.effects === undefined ? { rows: rowsOf(table, one) } : table, { ...one, ranges: against }, cards().models, real === undefined ? {} : { real });
};
const productShares = (...how) => said(...how).shares;
const whole = (x, unit) => wholeOf(x * unit);
const tenThousandths = (rows) => rows.map((row) => row.map((x) => Math.round(x * 1e4)));

/** The estimates of a situation's class shares: `own`, the curve of all its flops, and `of(use)`, the shares by the flops at these places (null: all), each by a curve of their own. */
function estimatesOf(situation, sums, solved) {
  const own = solved.map(fitCurve);
  return { own, of: (use = null) => centred([0, 1].map((p) => (use === null ? calibrationShares(sums[p], solved[p], own[p]) : calibrationShares(sums[p], solved[p].filter((_, k) => use.includes(k))))), situation.ranges, sums) };
}
const told = ({ name, cell, group, why, seats, bb, ante, history, potType, band, pot, behind }) => ({ name, cell, group, why, seats, bb, ante, history, potType, band, pot, behind });

function fitTable({ out, pass, log, seams }) {
  if (!FITTED.includes(pass)) throw usage(`a table is fitted to ${FITTED.join(', ')}`);
  const { form, sha, proceed, why } = formOf(out, seams);
  if (!proceed) throw usage(`the measurement does not go on: ${why.join('; ')} (ask)`);
  const ranges = rangesOf(out, pass, seams);
  const { sums } = loadSums(out, pass, ranges, seams);
  const curves = [];
  const situations = ranges.situations.map((situation, s) => {
    const solved = solvedOf(out, situation, ranges.solves);
    const { own, of } = estimatesOf(situation, sums[s], solved);
    curves.push({ cell: situation.cell, group: situation.group, curves: own.map((curve) => Array.from(curve)) });
    const { shares, moved } = of();
    // (how far two halves of the flops disagree: half of that is about the noise of the whole)
    const places = situation.flops.map((_, k) => k);
    const halves = [0, 1].map((odd) => of(places.filter((k) => k % 2 === odd)));
    const noise = [0, 1].map((p) => Array.from(shares[p], (_, c) => whole((halves[0].shares[p][c] - halves[1].shares[p][c]) / 2, 1e4)));
    return { ...told(situation), flops: situation.flops.map((flop) => flop.name), over: solved.over, moved: whole(moved, 1e4), reach: situation.reach, ranges: tenThousandths(situation.ranges), shares: shares.map((row) => Array.from(row, (x) => whole(x, 1e4))), noise };
  });
  const measured = json({ schema: 1, pass, plan: ranges.plan, eqr: ranges.eqr, situations });
  const curveText = json({ measured: sha256Hex(measured), curves });
  const effects = effectsOf(form, situations);
  // (what it was made from is in the table, and so in its hash; the table is written last: with it the pass is whole)
  const table = { id: `v2-${pass}`, status: 'calibrated', effects, source: { pass, form, chosen: sha, measured: sha256Hex(measured), curves: sha256Hex(curveText), plan: ranges.plan, ranges: ranges.eqr, flops: CALIBRATION_FLOPS, tree: 'light', code: measureCode() } };
  writeAtomic(path.join(out, pass, 'measured.json'), measured);
  writeAtomic(path.join(out, pass, 'curves.json'), curveText);
  writeAtomic(path.join(out, pass, 'table.json'), json(table));
  const built = buildEqrTable(offsetDefinition(table));
  onItsOwn(situations, built, log);
  log(`${path.join(out, pass, 'table.json')}: ${form}, ${effects.length} effects, the largest correction ${built.most.toFixed(3)} of the pot, hash ${built.hash}, as v2 ${releaseHash(built)}`);
}
/** The effects of a form from the situations of a measured file. */
export const effectsOf = (form, situations) => effectsOfForm(pairOf(), situations.map((one) => ({ ...one, ...readSituation(one), side: endOfHistory(one.history, one.seats).side })), form);

// ---- the form ----------------------------------------------------------------------------------------------------------
/** What a halves.json says of the forms: the record of form.json without its sources. Its whole numbers are all that is read. */
export function decisionOf(halves, { decide = chooseForm, log = () => {} } = {}) {
  const parts = (rows) => rows.map((row) => row.map((x) => x / 1e4));
  const situations = halves.situations.map((one) => ({ ...one, ...readSituation(one), groups: one.groups.map((group) => ({ odd: group.odd, shares: parts(group.shares), halves: group.halves.map(parts) })) }));
  const v1 = PRODUCT_EQR.v1();
  return decide({ situations, pair: pairOf(), models: cards().models, v1: (one) => rowsOf(v1, one), log });
}
/** Chooses the form on the second pass, once: halves.json, every number it is chosen by, and form.json, what came of it. */
function chooseOnce({ out, log, seams }) {
  const file = path.join(out, 'p2', 'form.json');
  if (fs.existsSync(file)) throw usage('the form is chosen: it is not chosen again');
  const ranges = loadRanges(out, 'p2', seams);
  const { sums } = loadSums(out, 'p2', ranges, seams);
  const listed = CALIBRATION_FLOPS.map(flopNamed);
  const situations = ranges.situations.map((situation, s) => {
    const { of } = estimatesOf(situation, sums[s], solvedOf(out, situation, ranges.solves));
    const places = situation.flops.map(({ name }) => listed.indexOf(name));
    const shares = (use) => of(use === null ? null : use.map((place) => places.indexOf(place))).shares.map((row) => Array.from(row, (x) => whole(x, 1e4)));
    return { ...told(situation), reach: situation.reach, ranges: tenThousandths(situation.ranges), shares: shares(null),
      groups: groupsOf(places).map(({ odd, places: four, halves }) => ({ odd, flops: four.map((place) => listed[place]), shares: shares(four), halves: halves.map(shares) })) };
  });
  const text = json({ schema: 1, plan: ranges.plan, ranges: seams.handed.ranges, solves: ranges.solves, code: measureCode(), situations });
  writeAtomic(path.join(out, 'p2', 'halves.json'), text);
  const decision = decisionOf(JSON.parse(text), { decide: seams.decide, log });
  writeAtomic(file, json({ schema: 1, halves: sha256Hex(text), plan: ranges.plan, code: measureCode(),
    given: 'the scores are of the ranges of the second pass, which were solved with a table of the first: that saw all eight flops, and the scores may lean to either side', ...decision }));
  log(`${file}: ${decision.taken ?? 'no form'}; ${decision.proceed ? 'the measurement goes on' : `the measurement does not go on: ${decision.why.join('; ')} (ask)`}`);
}
/** The chosen form: { form, sha (of form.json), proceed (what it says, or what was ruled of this very file), why }. `again`: it is worked out again from halves.json and has to be the same. */
function formOf(out, seams, { again = false, log = () => {} } = {}) {
  const file = path.join(out, 'p2', 'form.json');
  if (!fs.existsSync(file)) throw usage('no form is chosen (forms)');
  const text = readText(file);
  const { schema: _schema, halves, plan, code, given: _given, ...decision } = JSON.parse(text);
  const sha = sha256Hex(text);
  const ruled = sha === seams.ruled?.form;
  if (plan !== seams.plan.sha || code !== (ruled ? seams.ruled.code : measureCode())) throw new Error('the form was chosen for another plan or by other code');
  const halvesText = readText(path.join(out, 'p2', 'halves.json'));
  if (sha256Hex(halvesText) !== halves) throw new Error('halves.json is not what the form was chosen by');
  if (again && canonicalJson(JSON.parse(JSON.stringify(decisionOf(JSON.parse(halvesText), { decide: seams.decide, log })))) !== canonicalJson(decision)) throw new Error('form.json is not what halves.json says');
  if (ruled) log(`form.json says not to go on (${decision.why.join('; ')}); it goes on by a ruling: ${seams.ruled.ruling}`);
  return { form: decision.taken, sha, proceed: decision.proceed === true || ruled, why: decision.why };
}

/** The hash a table has once it is the product's v2: the same definition by that name. What is judged is what is taken in. */
export const releaseHash = ({ definition }) => buildEqrTable({ ...definition, id: 'v2' }).hash;

/**
 * How a table does on what it was fitted to, and v1 beside it (DESIGN §14.3.6-4: whether a validation is worth its flops): { ratio (of the errors), bias
 * (the mean of its size) }, not rounded.
 */
function onItsOwn(situations, table, log = () => {}) {
  let floor = 0;
  const rows = situations.map((one) => {
    const read = readSituation(one);
    const weights = dealWeights(pairOf(), read.reach);
    const [v1, mine] = [PRODUCT_EQR.v1(), table].map((table_) => {
      const { shares: m, floor: gaveUp } = said(table_, { ...one, ranges: read.ranges });
      floor = Math.max(floor, gaveUp);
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
  log(`all: v1 ${(100 * Math.sqrt(mean((row) => row.v1.squared))).toFixed(2)}, table ${(100 * Math.sqrt(mean((row) => row.mine.squared))).toFixed(2)} points, ratio ${ratio.toFixed(6)}; bias ${(100 * mean((row) => Math.abs(row.v1.bias))).toFixed(2)} and ${(100 * bias).toFixed(4)}; at most ${(100 * floor).toFixed(3)}% of a situation's deals are given up`);
  return { ratio, bias };
}

// ---- the order of the passes -------------------------------------------------------------------------------------------
/**
 * The table of a pass and what it was fitted to, as the folder holds it: { table, measured, curves, curvesSha }. Files of another fit, of another plan or form,
 * or made by other code are refused.
 */
function lineageOf(out, pass, seams) {
  const file = path.join(out, pass, 'table.json');
  if (!fs.existsSync(file)) throw usage(`there is no table of ${pass} yet`);
  const table = buildEqrTable(offsetDefinition(readJson(file)));
  const { source, id } = table.definition;
  const [measuredText, curveText] = ['measured.json', 'curves.json'].map((name) => readText(path.join(out, pass, name)));
  if (source.pass !== pass || id !== `v2-${pass}` || sha256Hex(measuredText) !== source.measured || sha256Hex(curveText) !== source.curves || source.plan !== seams.plan.sha) throw new Error(`the files of ${pass} are not what ${id} was fitted to`);
  if (source.code !== measureCode()) throw new Error(`${id} was fitted by other code: it is fitted again`);
  if (source.chosen !== formOf(out, seams).sha) throw new Error(`${id} is not of the form that was chosen`);
  return { table, measured: JSON.parse(measuredText), curves: JSON.parse(curveText).curves, curvesSha: source.curves };
}
/** The pass whose table is the candidate: the fourth once there is one, otherwise the third. The second's never is. */
const candidateOf = (out) => (fs.existsSync(path.join(out, 'p4', 'table.json')) ? 'p4' : 'p3');
// (in whole numbers: combos times millionths, of 1326 millions in all)
const width = (row) => row.reduce((sum, x, c) => sum + x * comboCount(HAND_CLASSES[c]), 0);
const ALL_HANDS = 1326e6;
const MOVED = 0.05 * ALL_HANDS;
/** The most a calibration range moved between the ranges a table was fitted to and those solved with it (the check): of ALL_HANDS. */
function movedMost(out, pass, seams, log = () => {}) {
  const { table, measured } = lineageOf(out, pass, seams);
  if (!fs.existsSync(path.join(out, 'check', 'ranges.json'))) throw usage('the check comes first');
  const check = loadRanges(out, 'check', seams);
  if (check.eqr.hash !== table.hash) throw usage(`the check is not of the table of ${pass}`);
  let most = 0;
  check.situations.forEach((one, s) => {
    const before = measured.situations[s];
    if (before.name !== one.name) throw new Error('the check is not of the calibration');
    for (const p of [0, 1]) most = Math.max(most, Math.abs(width(one.reach[p]) - width(before.reach[p])));
  });
  log(`the most a range moved: ${((100 * most) / ALL_HANDS).toFixed(4)} points of all hands`);
  return most;
}
/**
 * What a validation is opened for: the plan, the code, the choice of the form (and the ruling it goes on by), the candidate by the hash it has as v2, its
 * curves, and its numbers; and with it the situations and the flops that are measured beside it.
 */
function openedAs(out, pass, of, seams) {
  const { table, curvesSha } = lineageOf(out, of, seams);
  const { sha } = formOf(out, seams);
  return { schema: 1, pass, of, plan: seams.plan.sha, code: measureCode(), form: sha, ...(sha === seams.ruled?.form ? { ruled: seams.ruled } : {}), candidate: releaseHash(table), curves: curvesSha, effects: table.definition.effects,
    ...(pass === 'validation' ? { fourbet: listOf('fourbet', seams.plan).map((one) => ({ situation: situationName(one), cell: one.cell, group: one.group, flops: flopsOf(one, 'fourbet', seams).map(({ name }) => name) })) } : {}) };
}
/**
 * Makes the opening record of a validation (or of the reserve) under `out`: of a candidate that does well enough on what it was fitted to and whose ranges
 * stand still. It opens nothing by itself: it is registered, committed as tools/eqr-v2/opening.json, and the validation runs from a copy of that commit. The
 * reserve is for another candidate than the one that was validated.
 */
function openOnce({ out, pass, log, seams }) {
  if (pass !== 'validation' && pass !== 'reserve') throw usage('what is opened is the validation or the reserve');
  const file = path.join(out, `opening-${pass}.json`);
  const before = fs.existsSync(seams.opening) ? readJson(seams.opening) : null;
  if (fs.existsSync(file) || before?.pass === pass) throw usage(`the ${pass} is opened: it is not opened again (ask)`);
  const of = candidateOf(out);
  const { table, measured } = lineageOf(out, of, seams);
  const { ratio, bias } = onItsOwn(measured.situations, table);
  if (!mayBeValidated({ ratio, bias })) throw usage(`on what it was fitted to ${table.id} has ${ratio} of v1's error and a bias of ${bias}: the ${pass} is not opened (ask)`);
  const most = movedMost(out, of, seams);
  if (most > MOVED) throw usage(`a range moved by ${(100 * most) / ALL_HANDS} points on ${table.id}: ${of === 'p3' ? 'p4 comes first' : `the ${pass} is not opened (ask)`}`);
  const record = openedAs(out, pass, of, seams);
  if (pass === 'reserve') {
    const judged = path.join(out, 'validation', 'validation.json');
    if (!fs.existsSync(judged)) throw usage('the reserve is for a candidate made after a validation: there is none');
    if (readJson(judged).candidate.release === record.candidate) throw usage('the reserve is for a candidate made after the validation: this one was validated');
  }
  writeAtomic(file, json(record));
  log(`${file}: ${table.id}, ratio ${ratio}, bias ${bias}, ranges moved by ${(100 * most) / ALL_HANDS} points at the most`);
  for (const key of ['plan', 'code', 'form', 'candidate', 'curves']) log(`  ${key} ${record[key]}`);
  log('register these before the validation starts; it runs from a copy of the commit that has this file as tools/eqr-v2/opening.json');
}
/** The candidate of an opened validation, as lineageOf has it. Every command of a validation begins here: without the record in this copy, or with another candidate, form, plan or code than it names, none does anything. */
function openedFor(out, asked, seams) {
  const pass = asked === 'fourbet' ? 'validation' : asked; // (opened with it)
  if (!fs.existsSync(seams.opening)) throw usage(`the ${pass} is not opened in this copy of the code (open)`);
  const record = readJson(seams.opening);
  const of = candidateOf(out);
  if (record.pass !== pass) throw usage(`the opening record is of the ${record.pass}`);
  const mine = openedAs(out, pass, of, seams);
  for (const key of Object.keys(mine)) if (canonicalJson(record[key] ?? null) !== canonicalJson(mine[key])) throw usage(`the ${pass} was opened for another ${key}: it is no test of this one (ask)`);
  return lineageOf(out, of, seams);
}

// ---- the verdict -----------------------------------------------------------------------------------------------------
function judge({ out, pass, log, seams }) {
  if (PASSES[pass] === 'calibration') throw usage('a verdict is of the validation or the reserve (or what is told of the four-bet pots)');
  const { plan } = seams;
  // (the curves are those of the candidate's own fit: another fit's are refused)
  const { table, curves } = openedFor(out, pass, seams);
  const ranges = rangesOf(out, pass, seams);
  const { sums, total } = loadSums(out, pass, ranges, seams);
  const situations = ranges.situations.map((situation, s) => {
    // (the curve of the calibration's first situation of the same cell and group, or of the cell: it has seen none of these flops)
    const curve = (curves.find((one) => one.cell === situation.cell && one.group === situation.group) ?? curves.find((one) => one.cell === situation.cell)).curves;
    const solved = solvedOf(out, situation, ranges.solves);
    const draws = situation.flops.map((_, k) => centred([0, 1].map((p) => drawnShares(sums[s][p], total, solved[p][k], curve[p])), situation.ranges, sums[s]));
    const { name, cell, group, reach, flops } = situation;
    log(`${cell} ${group} ${name}: ${flops.length} draws`);
    return { ...told(situation), reach, ranges: tenThousandths(situation.ranges), flops: flops.map((flop) => flop.name), over: solved.over,
      moved: draws.map(({ moved }) => whole(moved, 1e6)), draws: draws.map(({ shares }) => shares.map((row) => Array.from(row, (x) => whole(x, 1e6)))) };
  });
  const stored = { schema: 1, pass, plan: plan.sha, candidate: { id: table.id, hash: table.hash, release: releaseHash(table) }, situations };
  if (pass === 'fourbet') { tellFourbet({ out, stored, table, log, seams }); return; }
  const verdict = verdictOf(stored, table, plan, seams);
  const report = reportOf(stored, table, verdict);
  writeAtomic(path.join(out, pass, 'validation.json'), json({ ...stored, verdict, report }));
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
  const list = listOf(stored.pass, plan);
  if (stored.plan !== plan.sha || stored.situations.length !== list.length) throw new Error('the validation is not of this plan');
  const used = stored.pass === 'reserve' ? drawnByValidation(plan, population) : [];
  list.forEach((situation, s) => {
    const one = stored.situations[s];
    const drawn = flopsOf(situation, stored.pass, { used, population }).map(({ name }) => name);
    if (one.name !== situationName(situation) || situationName(one) !== one.name || one.cell !== situation.cell || one.group !== situation.group || `${POT_TYPES[one.potType]}/b${one.band}` !== situation.cell || one.flops.join() !== drawn.join() || one.draws.length !== drawn.length) throw new Error(`${situationName(situation)}: not the planned situation, or not its draws`);
  });
}

/** What a stored measurement of the four-bet pots says of a table and of v1, by the verdict's own arithmetic: the errors and biases, and no verdict. */
export function fourbetOf(stored, table, plan, { population = flopPopulation } = {}) {
  if (stored.pass !== 'fourbet' || stored.candidate.release !== releaseHash(table)) throw new Error('the four-bet pots are of another table');
  checkPlanned(stored, plan, population);
  const v1 = PRODUCT_EQR.v1();
  const { rows, v1: before, candidate, bias } = validationVerdict(readValidation(stored).map((one) => ({ name: one.name, draws: one.draws, weights: one.weights, v1: productShares(v1, one), candidate: productShares(table, one) })),
    { situations: stored.situations.map(({ name }) => name), draws: 8 });
  return { rows, v1: before, candidate, bias };
}
function tellFourbet({ out, stored, table, log, seams }) {
  const told_ = fourbetOf(stored, table, seams.plan, seams);
  writeAtomic(path.join(out, 'fourbet', 'fourbet.json'), json({ ...stored, told: told_ }));
  for (const row of told_.rows) log(`${row.name}: v1 ${toldPoints({ squared: row.v1, se: row.se.v1 })}, candidate ${toldPoints({ squared: row.candidate, se: row.se.candidate })}, bias ${points(row.biasV1)} and ${points(row.bias)}`);
  log(`four-bet pots, in no verdict: v1 ${toldPoints(told_.v1)}, candidate ${toldPoints(told_.candidate)}`);
}

/** The verdict on a stored validation, from its whole numbers alone. `table`: the candidate, by its own name or as the product's v2. */
export function verdictOf(stored, table, plan, { population = flopPopulation } = {}) {
  if (!['validation', 'reserve'].includes(stored.pass) || stored.candidate.release !== releaseHash(table)) throw new Error('the validation is of another table');
  checkPlanned(stored, plan, population);
  const v1 = PRODUCT_EQR.v1();
  return validationVerdict(readValidation(stored).map((one) => ({ name: one.name, draws: one.draws, weights: one.weights, v1: productShares(v1, one), candidate: productShares(table, one) })), { situations: plan[stored.pass].map(situationName), draws: 8 });
}

const STRONG = 970_000; // (millionths) a measured share the two-seat rule comes near to only at its bounds
/**
 * What the table of errors says besides the verdict (DESIGN §14.3.6; whole UNITs): per situation the errors of both tables when real cards are dealt whatever
 * the seats and when they are said against the reach itself, without the floor of the flop solves; the deals of the classes that were measured above
 * STRONG of the pot and their part of the errors; the deals at which the candidate has a class give the pot up; and the draw that stands furthest from its
 * situation's mean. Per cell the means over its situations, and how many different flops were drawn. No part of it decides anything.
 */
export function reportOf(stored, table, verdict) {
  const v1 = PRODUCT_EQR.v1();
  const situations = readValidation(stored).map((one) => {
    const both = (how, part = null) => ({ v1: errorOf(productShares(v1, one, how), one, part), candidate: errorOf(productShares(table, one, how), one, part) });
    const strong = [0, 1].map((p) => one.draws[0][p].map((_, c) => one.draws.reduce((sum, shares) => sum + shares[p][c], 0) > STRONG * one.draws.length));
    const deals = strong.reduce((sum, row, p) => sum + row.reduce((part, is, c) => part + (is ? one.weights[p][c] / 2 : 0), 0), 0);
    const widest = widestDraw(one);
    return { name: one.name, realCards: both({ real: true }), withoutFloor: both({ against: one.reach }), strong: { deals: whole(deals, 1e6), ...both({}, strong) }, gaveUp: whole(said(table, one).floor, 1e6), widest: { ...widest, flop: one.flops[widest.k] } };
  });
  const mean = (list) => ({ squared: wholeOf(list.reduce((sum, { squared }) => sum + squared, 0) / list.length), se: wholeOf(Math.sqrt(list.reduce((sum, { se }) => sum + se * se, 0)) / list.length) });
  const cells = [...new Set(stored.situations.map(({ cell }) => cell))].map((cell) => {
    const of = (list) => list.filter((_, s) => stored.situations[s].cell === cell);
    const [rows, more] = [of(verdict.rows), of(situations)];
    const both = (read) => ({ v1: mean(more.map((one) => read(one).v1)), candidate: mean(more.map((one) => read(one).candidate)) });
    const size = (key) => wholeOf(rows.reduce((sum, row) => sum + Math.abs(row[key]), 0) / rows.length);
    return { cell, situations: rows.length, v1: mean(rows.map((row) => ({ squared: row.v1, se: row.se.v1 }))), candidate: mean(rows.map((row) => ({ squared: row.candidate, se: row.se.candidate }))),
      bias: { v1: size('biasV1'), candidate: size('bias') }, realCards: both((one) => one.realCards), withoutFloor: both((one) => one.withoutFloor),
      strong: { deals: wholeOf(more.reduce((sum, one) => sum + one.strong.deals, 0) / more.length), ...both((one) => one.strong) } };
  });
  return { situations, cells, flops: new Set(stored.situations.flatMap(({ flops }) => flops)).size, over: stored.situations.reduce((sum, { over }) => sum + over, 0) };
}

// ---- another tree --------------------------------------------------------------------------------------------------------
const TREE_CELLS = Object.freeze(['4bet/b2', '3bet/b2']);
/** The first situation of the two small cells, each on four of its flops, solved on the standard tree too, and how far its class shares move: a limit that is told, not a rule. */
async function otherTree({ out, pass, seconds, threads, log, seams }) {
  if (pass !== 'p3' && pass !== 'p4') throw usage('the trees are of p3 or p4');
  openedFor(out, 'validation', seams);
  if (pass !== candidateOf(out)) throw usage('the trees are of the pass whose table the validation was opened for');
  const ranges = rangesOf(out, pass, seams);
  const chosen = TREE_CELLS.map((cell) => ranges.situations.find((one) => one.cell === cell)).map((situation) => ({ situation, flops: situation.flops.length === 8 ? situation.flops.filter(({ k }) => k % 2 === 0) : situation.flops }));
  const wanted = (tree) => chosen.flatMap(({ situation, flops }) => flops.map(({ k, name }) => ({ situation, k, ...flopTask(situation, name, tree) })));
  const left = await solveWanted([...wanted('light'), ...wanted('standard')], { out, pass, seconds, threads, log, seams });
  if (left > 0) return left;
  const rows = chosen.map(({ situation, flops }) => {
    const weights = dealWeights(pairOf(), situation.reach.map((row) => row.map((x) => x / 1e6)));
    const [light, standard] = ['light', 'standard'].map((tree) => solvedOf(out, situation, ranges.solves, { tree, flops }).map((solved) => {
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
  writeAtomic(path.join(out, pass, 'trees.json'), json({ schema: 1, pass, plan: ranges.plan, eqr: ranges.eqr, situations: rows }));
  return 0;
}

// ---- the command line -------------------------------------------------------------------------------------------------
const COMMANDS = Object.freeze({ take: takeOver, forms: chooseOnce, ranges: preflopRanges, flops: solveFlops, sums: makeSums, fit: fitTable, trees: otherTree, open: openOnce, verdict: judge });
/**
 * `seams` (tests): another `plan` ({ sha, calibration, validation, reserve, fourbet }), `solveFlop`, `startPreflop` (the preflop solver), `population` of flops, what is
 * `handed` over, `decide` (chooseForm), `addUp` (everyFlop), what is `ruled`, or the file of the `opening` record.
 */
export async function main(argv, { log = (line) => process.stdout.write(`${line}\n`), plan = null, solveFlop: solve = solveFlop, startPreflop = startPreflopSolve, population = flopPopulation, handed = HANDED, decide = chooseForm, addUp = everyFlop, opening = OPENING_FILE, ruled = RULED } = {}) {
  const [command, ...rest] = argv;
  const options = { out: null, pass: null, from: null, tables: null, threads: '5', seconds: 'Infinity', only: null };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '');
    if (!rest[i]?.startsWith('--') || !Object.hasOwn(options, key) || rest[i + 1] === undefined) throw usage(`unknown option ${rest[i]}`);
    options[key] = rest[i + 1];
  }
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw usage(`the commands are ${Object.keys(COMMANDS).join(', ')}`);
  if (options.out === null || !path.isAbsolute(options.out)) throw usage('--out is the absolute path of a folder');
  const second = command === 'take' || command === 'forms'; // (of the second pass, and of no other)
  if (second ? options.pass !== null : !Object.hasOwn(PASSES, options.pass ?? '')) throw usage(second ? `${command} is of p2 alone` : `--pass is one of ${Object.keys(PASSES).join(', ')}`);
  const threads = Number(options.threads);
  if (!Number.isInteger(threads) || threads < 1 || threads > 16) throw usage('--threads is a whole number from 1 to 16');
  const seconds = Number(options.seconds);
  if (!(seconds > 0)) throw usage('--seconds is more than nothing');
  const seams = { plan: plan ?? loadPlan(), solveFlop: solve, startPreflop, population, handed, decide, addUp, opening, ruled };
  return COMMANDS[command]({ out: options.out, pass: options.pass, from: options.from, tablesDir: options.tables, only: options.only, seconds, threads, log, seams });
}

if (isMainThread && process.argv[1] !== undefined && path.resolve(process.argv[1]) === SELF) {
  main(process.argv.slice(2)).catch((error) => { process.stderr.write(`${error.stack ?? error.message}\n`); process.exitCode = error.exitCode ?? 1; });
}
