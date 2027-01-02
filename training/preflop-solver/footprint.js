// The memory of a preflop solve before it is made (DESIGN §4.9), pure. estimatePreflopBytes counts, for each phase of
// a solve, the bytes alive at once (with what earlier phases left alive) and returns the largest: a caller checks it
// against its allowance before it reads a table or builds a model, and starts nothing when it is short.
//
// Typed arrays are counted exactly: a part and the shared arrays of a thread report the counts that size them
// (kernel.js footprint), and partBytes / sharedBytes turn those counts into bytes for any number of classes. The
// counts of a solve are taken from the same tree run once with one class (its caches fill as a real pass fills them,
// key for key; a real pass with a class of no reach allocates no more). JS objects (the tree, the end states, the
// prepared nodes) and each thread's base are constants per element, measured on this machine and rounded up.
//
// An ICM spec (#498 PR-B2b, DESIGN §13.6) adds, only then: the model's win and tie rows (and the three-seat joint model's
// ordering and tie tensors, the independent model without its Q), the ordering families' factors in place of Q's, the
// clipping lists counted at their bound (CLIP_CELLS_MAX cells for every key of the tree: the lists are made from the
// tables, after the estimate), each thread's value table and pair matrices, each part's V - B rows and scratch, the
// threads' working areas beside the factors (#583, loops.js), and the result header's utility and clipping figures. A chip
// spec's estimate is the estimate of PR-B2a, and since #626 three doubles a node in the result phase, as an ICM one's is.
import { BB } from './spec.js';
import { buildTree } from './tree.js';
import { createPart, prepareShared } from './kernel.js';
import { valueTable } from './icm-ends.js';
import { familiesOf, icmFamiliesOf } from './solver.js';
import { planSplit } from './split.js';
import { factorsWanted } from './factors.js';
import { LOOPS_TERMS, roomBytes } from './loops.js';
import { invalid } from './errors.js';
import { LOWRANK_ICM_VERSION, LOWRANK_TERMS } from './versions.js';
import {
  CLIP_CELLS_MAX, CLIP_WIDTH, clipKeysOf, clipLists,
} from './icm-prep.js';
import { HASH_CHUNK_BYTES, canonicalJson } from './identity.js';

export const BASE_BYTES = Object.freeze({ process: 64 * 1024 ** 2, worker: 24 * 1024 ** 2 });
// JS objects, per element (measured with Node 26 on trees of 2 to 9 seats, rounded up): every thread's copy of the
// tree and its end states, and what each part prepares for its nodes, end states and forced folds
export const OBJECT_BYTES = Object.freeze({
  treeNode: 750, treeTerminal: 750, treeForced: 520, ends: 560, partNode: 350, partTerminal: 350, partForced: 120, part: 24576,
});
const TRIPLE_ORDERINGS = 13;
const PAIR_ORDERINGS = 3;
// (ICM) the matrices and value vectors of the five ordering families' factors (icm-prep.js decomposeIcm)
const ICM_FAMILY_MATRICES = 8;
const ICM_FAMILY_VALUES = 5;
// (ICM) a bound on the result header's utility, clipping totals and ICM factor hash, and on each clipping key's entry
export const ICM_HEADER = Object.freeze({ base: 512, perKey: 128 });
// (ICM, from five seats: #498 PR-B2b, DESIGN §13.6; measured anew for #581) what the workers of an ICM solve hold beyond what is counted
// here, by the number of seats a share of their estimated bytes. On macOS (Node 26, this machine, in the heavy-run lock) the resident
// set rises as the workers start by more than V8 counts (heaps and buffers), and by amounts that differ from run to run: eleven runs
// of one request (nine seats of 100BB, ante 100%, sng-50-30-20, five threads) took 2368 to 3393 MiB. A chip solve's workers take less
// (they reuse what the model's build let go of). The shares are multiples of 0.05 with which every run measured is within 1.7 / 1.15
// of its estimate (DESIGN §12.5). Seven to nine seats need 0.9432 at most (that request with its factors kept; without, 0.7818):
// 0.95. These runs had no limit on the workers' young heap; nine seats with the limit (preflopWorkerOptions) took 2451 MiB at most in
// nine runs, which need 0.17, but what made the high one is not known. Five and six seats need 0.0809 at most and have a share of their
// own, 0.3, set after it was seen what a larger one does to them (the coordinator's rulings): with 0.95, and still with 0.65, hosts of
// some 6 to 8.5 GiB would have solved six seats on fewer threads than before #581. With these shares, of 60 games of four to nine seats in
// prize money on 1 to 24 threads, whatever the host's memory, none is refused that was not, and two kinds get fewer threads than before,
// since each worker counts for 0.95 of its bytes more and not for 0.65: nine seats from thirteen threads on, on hosts of 13.28 to 20.42
// GiB (two fewer at most), and eight seats from 22 threads on, on hosts of 13.25 to 14.08 GiB (one fewer). On more than five threads
// nothing was measured. Four seats stay within it without a share (1.18 of the estimate at most). Measured on macOS only; elsewhere it
// may be less.
export const ICM_WORKER_NATIVE = Object.freeze({ 5: 0.3, 6: 0.3, 7: 0.95, 8: 0.95, 9: 0.95 });

/** The bytes of a part's typed arrays from its footprint counts (kernel.js createPart footprint). */
export function partBytes(fp, C, r) {
  const f8 = 8;
  let b = 4 * fp.edges + 3 * 4 * fp.n; // localOf; inputRow and the two slot maps
  b += 4 * f8 * fp.L * C; // R, S, sigma, average
  b += f8 * fp.rows * C * (fp.independent ? 2 : 1) + f8 * fp.rows; // own (and wv), mass
  b += 2 * f8 * fp.L * C + f8 * fp.L; // T, B, Ts
  b += 2 * f8 * (fp.vec * (C + 1) + fp.scalars); // out, outB
  b += 3 * f8 * fp.nodes * C; // ownReach, cfMass, classValue
  b += 2 * 4 * C + 2 * f8 * C + f8; // supA, supB, tmpV, tmpB, tmpS
  b += fp.proj * f8 * C * r + fp.cross * (f8 * C * r + C) + fp.pool * f8 * C * C;
  // (ICM) the end states' V - B rows, the pass's scratch (six vectors of C, two of the seats, two of the 13 orderings
  // and nine numbers) and the three clipping figures
  if (fp.icm !== undefined) b += f8 * fp.icm.coef + f8 * (6 * C + 2 * fp.n + 2 * TRIPLE_ORDERINGS + 9) + 3 * f8;
  return b;
}

/** The bytes of a thread's own shared arrays from their footprint counts (kernel.js prepareShared footprint). */
export function sharedBytes(fp, C) {
  let b = 4 * fp.edges + 8 * C + (fp.joint ? 8 * C : 0);
  if (fp.weight2) b += 2 * 8 * C * C;
  b += fp.matrices * 2 * 8 * C * C + fp.pairShare3 * 8 * C * C;
  if (fp.ownSsym) b += 8 * C * C * C;
  // (ICM) the value table (V and the baselines of every end), the two-seat win and tie matrices, a list made here
  if (fp.icm !== undefined) {
    b += 8 * fp.icm.seats * (fp.icm.outcomes + fp.icm.ends) + (fp.icm.pairs ? 4 * 8 * C * C : 0) + 8 * CLIP_WIDTH * fp.icm.clipCells;
  }
  return b;
}

/** The bytes of a part's answer buffers at C classes (out or outB: vector slots C + 1, scalar slots 1). */
export const answerBytes = (fp, C) => 8 * (fp.vec * (C + 1) + fp.scalars);

/** The JS objects of one thread's tree and end states, and of the parts it prepares (nodes, terminals, forced). */
export function objectBytes(tree, {
  nodes, terminals, forced, parts,
}) {
  const B = OBJECT_BYTES;
  const own = tree.nodes.length * B.treeNode + tree.terminals.length * (B.treeTerminal + B.ends) + tree.forced.length * B.treeForced;
  return own + nodes * B.partNode + terminals * B.partTerminal + forced * B.partForced + parts * B.part;
}

/** A one-class model of `kind` (the same arrays, length 1) to count a tree's caches with; `icm`: made for ICM. */
function oneClassModel(kind, icm = false) {
  const of = (x) => Float64Array.of(x);
  const rows = icm ? { pairWin: of(0.5), pairTie: of(0) } : {};
  if (kind === 'joint2') {
    return {
      kind, seats: 2, classes: 1, pairW: of(1), pairE: of(0.5), ...rows,
    };
  }
  if (kind === 'joint3') {
    return {
      kind,
      seats: 3,
      classes: 1,
      pairW: of(1),
      pairE: of(0.5),
      W3: of(1),
      WS: [of(1 / 3), of(1 / 3), of(1 / 3)],
      WQ01: of(0.5),
      WQ02: of(0.5),
      WQ12: of(0.5),
      ...rows,
      ...(icm ? {
        orders: Array.from({ length: TRIPLE_ORDERINGS - 1 }, () => of(1 / TRIPLE_ORDERINGS)), WT01: of(0), WT02: of(0), WT12: of(0),
      } : {}),
    };
  }
  return {
    kind, classes: 1, m: of(1), pairE: of(0.5), S: of(1 / 3), Q: icm ? null : of(0.5), ...rows,
  };
}

/**
 * The footprints of every holder of a split: the coordinator (the root part, and every unit when it holds them) and
 * each worker. A one-class solve runs one iteration and one best-response pass, each holder with its own shared arrays.
 */
function holderFootprints(spec, tables, kind, {
  threads, lowrank, icm, values,
}) {
  const tree = buildTree(spec, tables);
  const model = oneClassModel(kind, icm);
  const eqr = tables.eqr === null ? null : { ...tables.eqr, classes: 1, R: new Float64Array(tables.eqr.R.length / tables.eqr.classes).fill(1) };
  const families = icm ? icmFamiliesOf(tree) : familiesOf(tree);
  // (ICM) the five ordering families' one-class factors, and the ordering rows an exact solve reads
  const icmFactors = icm ? {
    icm: families.orders ? {
      version: LOWRANK_ICM_VERSION,
      mats: Array.from({ length: ICM_FAMILY_MATRICES }, () => Float64Array.of(1)),
      vals: Array.from({ length: ICM_FAMILY_VALUES }, () => Float64Array.of(1 / TRIPLE_ORDERINGS)),
    } : null,
  } : {};
  const factors = lowrank ? {
    r: 1, classes: 1, U: families.S ? Float64Array.of(1) : null, lam: families.S ? Float64Array.of(1 / 3) : null, P: families.Q ? Float64Array.of(1) : null, Qr: families.Q ? Float64Array.of(1) : null, sig: families.Q ? Float64Array.of(0.5) : null, ...icmFactors,
  } : null;
  // (ICM) what the caller of prepareShared gives every holder, as prepareSolve does: the clipping lists and the exact
  // mode's ordering rows (the lists are counted at their bound, once: estimatePreflopBytes)
  // (implementation review r2) and the end-state value table, made once by the estimator (preflopEstimator) for every holder
  // and every thread count: a holder's table is its own in a solve and counted so here (kernel.js prepareIcm), but making it
  // anew for each holder (the ICM of every outcome of every end) held the service seconds on a nine-seat table. Its values
  // are needed, not only its shapes: what a part allocates depends on which of them are 0.
  const given = icm ? {
    clip: families.S ? clipLists(tree, { ...tables, eqr }, model) : null,
    orderRows: kind === 'independent' && !lowrank && families.orders
      ? { probs: new Float32Array(TRIPLE_ORDERINGS).fill(1 / TRIPLE_ORDERINGS), scale: Float64Array.of(1) } : null,
    values,
  } : {};
  const plan = planSplit(tree, { threads });
  const lists = threads === 0 ? [tree.units.map((_, u) => u)] : [[], ...plan.assignment];
  // one shared per holder, its parts; the coordinator (first) also holds the root part
  const holders = lists.map((units, h) => {
    const shared = prepareShared({
      tree, tables: { ...tables, eqr }, model, exact: !lowrank, factors, Ssym: kind === 'independent' && !lowrank ? Float64Array.of(1 / 3) : null, ...given,
    });
    return {
      shared, root: h === 0 ? createPart(shared, -1) : null, parts: units.map((u) => createPart(shared, u)), units,
    };
  });
  const root = holders[0].root;
  const byUnit = new Map();
  for (const holder of holders) for (const part of holder.parts) byUnit.set(part.unitIndex, part);
  // one iteration and one best-response pass, in the order of split.js
  root.forward(root.sigma, null);
  for (const [u, part] of byUnit) {
    part.forward(part.sigma, root.inputsFor(u));
    part.leaves();
    part.update(1);
  }
  root.leaves();
  for (const [u, part] of byUnit) root.addSlots(u, part.out, null);
  root.update(1);
  root.refreshAverage();
  root.forward(root.average, null);
  for (const [u, part] of byUnit) {
    part.refreshAverage();
    part.forward(part.average, root.inputsFor(u));
    part.leaves();
    part.measure(BB);
  }
  root.leaves();
  for (const [u, part] of byUnit) root.addSlots(u, part.out, part.outB);
  root.measure(BB);
  return { tree, plan, holders };
}

/**
 * The model's bytes as kept, and the peak while it is built, for a descriptor (DESIGN §4.9 phase 1). `icm`: a model made
 * for ICM (DESIGN §13.4.0): the pair win and tie rows; joint3's twelve ordering and three tie tensors; independent no Q,
 * and the snapshot's ordering rows, which the model keeps (they are the snapshot's own arrays, not a copy) until the solve
 * lets them go once it is prepared: counted as kept all the same, since the freed blocks stay resident (§12.5). `givenBack` (#581):
 * the rows are made once from the table in memory that goes back before a worker starts (ordering-rows.js): beside what is kept,
 * as `rows`, and P2's model and its snapshot are of the pair table alone. The peak then also holds what the rows' two copies used to
 * hide: the start's message as it came and its arrays (the tables' files and kept factors, `given` bytes of them), beside the
 * readers' own copy of the files.
 */
export function modelBytes({
  kind, classes: C, source, triple, tableBytes = {}, icm = false,
}, { givenBack = false, given = 0 } = {}) {
  const C2 = C * C;
  const C3 = C2 * C;
  const files = (tableBytes.pair ?? 0) + (tableBytes.triple ?? 0);
  // a content identity hashes the raw rows a chunk at a time (identity.js float64LeStream)
  const hashing = source === 'content' ? HASH_CHUNK_BYTES : 0;
  // the pair source's dealt cells (one byte each) live while a joint model is built
  const dealt = C2;
  const rows = icm ? 2 * 8 * C2 : 0;
  if (kind === 'joint2') {
    const kept = 2 * 8 * C2 + rows;
    return { kept, shared: 0, peak: files + kept + dealt + (source === 'content' ? 4 * 8 * C2 + hashing : 0) };
  }
  if (kind === 'joint3') {
    const tensors = (7 + (icm ? TRIPLE_ORDERINGS - 1 + 3 : 0)) * 8 * C3;
    const kept = 2 * 8 * C2 + rows + tensors;
    const building = dealt + TRIPLE_ORDERINGS * 8 * C3 + (source === 'content' ? (1 + TRIPLE_ORDERINGS) * 8 * C3 + 4 * 8 * C2 + hashing : 0);
    return { kept, shared: tensors, peak: files + kept + building };
  }
  // independent: P2's model, its snapshot (P2's is let go once it is made), then this model from the snapshot; P2
  // keeps two class vectors (the marginal and the weights as given)
  const p2 = (triple && !givenBack ? TRIPLE_ORDERINGS * 4 * C3 + 8 * C3 : 0) + PAIR_ORDERINGS * 8 * C2 + 2 * 8 * C;
  const families = triple ? (icm ? 1 : 2) * 8 * C3 : 0;
  const orderRows = icm && triple ? orderRowBytes(C) : 0;
  const kept = families + 8 * C2 + 8 * C + rows + (givenBack ? 0 : orderRows);
  if (givenBack) return { kept, shared: families, peak: files + 2 * (files + given) + 2 * p2 + orderRows + kept, rows: orderRows };
  return { kept, shared: families, peak: files + Math.max(2 * p2, p2 + kept - orderRows + hashing) };
}

/**
 * The bytes of a solve, phase by phase, and their largest (`total`). `descriptor`: what is known before any table is
 * read: { kind: 'joint2' | 'joint3' | 'independent', classes, source: 'tables' | 'content', triple (independent: the
 * model has a three-seat table), tableBytes: { pair, triple } (the files the caller reads), icm (made for ICM: the spec's
 * utility is ICM) }. `threads` as planSplit.
 */
export function estimatePreflopBytes(spec, tables, descriptor, options = {}) {
  return preflopEstimator(spec, tables, descriptor)(options);
}

/**
 * estimatePreflopBytes for one solve at several thread counts (an admission that tries them from the most down): what the
 * counts share — the descriptor's checks, the tree's families and (ICM) the end-state value table — is made once. Returns
 * ({ threads, exact, rank }) => the estimate, the same as estimatePreflopBytes's; its `factors` says what the solve decomposes at the
 * usual rank (factors.js factorsWanted), or null.
 */
export function preflopEstimator(spec, tables, descriptor) {
  const { kind, classes: C } = descriptor;
  if (!['joint2', 'joint3', 'independent'].includes(kind) || !Number.isInteger(C) || C < 1) throw invalid('a model descriptor');
  const icm = spec.utility?.kind === 'icm';
  if (icm !== (descriptor.icm === true)) throw invalid('a model descriptor made for another utility than the spec\'s');
  const shapeTree = buildTree(spec, tables);
  const families = icm ? icmFamiliesOf(shapeTree) : familiesOf(shapeTree);
  const values = icm ? valueTable(shapeTree, shapeTree.utility.prizes) : null;
  const estimate = ({ threads = 0, exact = false, rank = null } = {}) => estimateOf(spec, tables, descriptor, {
    threads, exact, rank, icm, families, values,
  });
  return Object.assign(estimate, { factors: factorsWanted({ kind, icm, families, rank: Math.min(LOWRANK_TERMS, C), classes: C }) });
}

function estimateOf(spec, tables, descriptor, {
  threads, exact, rank, icm, families, values,
}) {
  const { kind, classes: C } = descriptor;
  const r = rank === null ? Math.min(LOWRANK_TERMS, C) : rank;
  const three = families.S || families.Q || (icm && families.orders);
  const lowrank = kind === 'independent' && !exact && three;
  const { tree, holders } = holderFootprints(spec, tables, kind, {
    threads, lowrank, icm, values,
  });
  // the chip families' factors (S, Q), and the ICM ordering families' in place of Q's (DESIGN §13.6)
  const icmFactorBytes = lowrank && icm && families.orders ? ICM_FAMILY_MATRICES * 8 * C * C * r + ICM_FAMILY_VALUES * 8 * C * r : 0;
  const factorBytes = lowrank
    ? ((families.S ? 1 : 0) + 2 * (families.Q ? 1 : 0)) * 8 * C * C * r + ((families.S ? 1 : 0) + (families.Q ? 1 : 0)) * 8 * C * r + icmFactorBytes : 0;
  // (ICM, #581; modelBytes reads it for an independent model alone) the lab's model of the tables, unless the solve is exact, whose kernel reads the rows to the end. (A model of P2's snapshot
  // under the tables' pins, as a test makes one, holds its rows longer than is counted here.)
  const givenBack = icm && descriptor.source === 'tables' && descriptor.triple && !exact;
  const model = modelBytes(descriptor, { givenBack, given: factorBytes });
  const rowsOnce = model.rows ?? 0;
  // (ICM, #583) what the memory of the loops holds beyond the factors: a working area for this thread and for each worker, and the
  // rest of its last page (loops.js)
  const loopsBytes = lowrank && icm && r === LOOPS_TERMS ? roomBytes(factorBytes, threads + 1, C) - factorBytes : 0;
  // (ICM) the clipping lists at their bound: CLIP_CELLS_MAX cells of every key the tree's three-seat flop ends reach
  const clipKeys = icm && families.S ? clipKeysOf(tree, tables).length : 0;
  const clipBytes = clipKeys * CLIP_CELLS_MAX * CLIP_WIDTH * 8;
  const ssymBytes = kind === 'independent' && families.S && !lowrank ? 8 * C * C * C : 0;
  // (ICM) the exact mode's ordering rows, copied once onto shared memory for the workers (solver.js prepareSolve)
  const rowsBytes = icm && kind === 'independent' && families.orders && !lowrank && threads > 0 ? orderRowBytes(C) : 0;
  const n = active(C);
  // one owner's decomposition at a time (lowrank.js topSingular, the larger of the two): its n x n matrix; the block
  // and A^T times the block (2 x p vectors of n); the packed input and output of the blocked products (2 x n x p) and
  // their running sums (p); the projected matrix, its Jacobi copy and rotations (3 x p^2) and values (p); the left and
  // right vectors kept (2 x r of n), their values (r) and one product (n); the owner lists (2 x C)
  const vectors = Math.min(n, r + 8);
  const kept = Math.min(r, n);
  // (ICM) the ordering families' matrix of one owner beside the S family's, which may not be collected yet
  const decomposing = lowrank
    ? 8 * n * n + 8 * (4 * n * vectors + 2 * vectors + 3 * vectors ** 2 + 2 * kept * n + kept + n) + 2 * 8 * C + (icm && families.orders ? 8 * n * n : 0) : 0;
  const eqrBytes = tables.eqr === null ? 0 : tables.eqr.R.byteLength;
  // the run: the model's (shared) arrays, factors and Ssym once; each holder its base, objects, shared and parts
  const width = kind === 'independent' ? C + 1 : C;
  // the coordinator's own arrays besides the root part: the class weights of every seat and the plan's holder of each unit
  const coordinator = 8 * spec.seats * C + 4 * tree.units.length;
  // (ICM) a best-response answer of a part also carries its clipping figures of the pass (split.js: three doubles)
  const clipAnswerBytes = icm ? 3 * 8 : 0;
  const perHolder = holders.map((holder, h) => {
    const parts = [...(holder.root === null ? [] : [holder.root]), ...holder.parts];
    const typed = sharedBytes(holder.shared.footprint(), C) + parts.reduce((s, p) => s + partBytes(p.footprint(), C, r), 0) + (h === 0 ? coordinator : 0);
    let bytes = typed;
    const counts = {
      nodes: parts.reduce((s, p) => s + p.nodeList.length, 0),
      terminals: holder.units.reduce((s, u) => s + tree.units[u].terminals.length, 0) + (holder.root === null ? 0 : tree.terminals.filter((t) => t.unit < 0).length),
      forced: holder.units.reduce((s, u) => s + tree.units[u].forced.length, 0) + (holder.root === null ? 0 : tree.forced.filter((f) => f.unit < 0).length),
      parts: parts.length,
    };
    // every holder builds the whole tree (a worker rebuilds it from the spec and checks its hash: DESIGN §4.9)
    const objects = objectBytes(tree, counts);
    bytes += objects;
    // a request's inputs and its answers (a best response answers two buffers) as they pass, here and at the other end
    const inputs = holder.units.reduce((s, u) => s + tree.units[u].entryLasts.filter((e) => e >= 0).length * width * 8, 0);
    const answers = holder.parts.reduce((s, p) => s + 2 * answerBytes(p.footprint(), C) + clipAnswerBytes, 0);
    bytes += inputs + answers;
    // a worker's copies of what is not on shared memory (DESIGN §4.9): the EQR grid and the model's small arrays (the
    // pair W and e of a joint model; the marginal and the pair e of an independent one); with ICM the pair win and tie rows
    const icmCopies = icm ? 2 * 8 * C * C : 0;
    const copies = h > 0 ? eqrBytes + (kind === 'independent' ? 8 * C * C + 8 * C : 2 * 8 * C * C) + icmCopies : 0;
    bytes += copies;
    return {
      bytes, typed, base: h === 0 ? BASE_BYTES.process : BASE_BYTES.worker, inputs, answers, objects, copies,
    };
  });
  const sharedOnce = model.kept + factorBytes + loopsBytes + ssymBytes + eqrBytes + clipBytes + rowsBytes;
  // with workers, the coordinator also holds every request's inputs and every answer as it arrives
  const coordinatorMessages = holders.length > 1
    ? tree.units.reduce((s, unit) => s + 8 * unit.entryLasts.filter((e) => e >= 0).length * width, 0)
      + holders.slice(1).reduce((s, holder) => s + holder.parts.reduce((t, p) => t + 2 * answerBytes(p.footprint(), C) + clipAnswerBytes, 0), 0)
    : 0;
  const run = sharedOnce + perHolder.reduce((s, x) => s + x.bytes + x.base, 0) + coordinatorMessages;
  // the result: the units' pages and the root's strategy sums arrive, then the result arrays (and the caller's copy),
  // then its bytes; the workers still hold their parts until they are closed
  const pages = tree.units.reduce((s, unit, u) => {
    const holder = holders.find((x) => x.units.includes(u));
    const part = holder.parts.find((p) => p.unitIndex === u);
    return s + 8 * (part.L * C + 3 * unit.nodes.length * C);
  }, 0) + 8 * holders[0].root.L * C;
  const arrays = 8 * (tree.edges * C + 3 * tree.nodes.length * C);
  // (#626) what each node's decision alone loses, a double a node: as the parts give them (every node is in one part), in one array,
  // and that array once more as it leaves for the service, beside the result and its bytes
  const nodeLosses = 3 * 8 * tree.nodes.length;
  // the header is canonical JSON: its node list is known from the tree, and so is the one label whose length the
  // table decides (`eqr-<id>-<status>`, counted at three bytes per UTF-16 unit: the most either the string or its UTF-8
  // bytes take); the rest (hashes, gains, the other labels) is under HEADER_REST bytes. encodeResult holds it three
  // times at once (the string, its UTF-8 bytes and their copy in the output) beside the blocks.
  const eqrLabel = tables.eqr === null ? 0 : 3 * canonicalJson(`eqr-${tables.eqr.id}-${tables.eqr.status}`).length;
  const icmHeader = icm ? ICM_HEADER.base + ICM_HEADER.perKey * clipKeys : 0;
  const header = canonicalJson(tree.nodes.map((node) => ({ seat: node.seat, history: node.history, actions: [...node.actions] }))).length + eqrLabel + HEADER_REST + icmHeader;
  const encoding = 12 + 3 * header + arrays;
  // the decomposition and the symmetrized S: in the coordinator, before any worker starts (DESIGN §4.9), with the EQR
  // table and its tree
  const treeObjects = objectBytes(tree, {
    nodes: 0, terminals: 0, forced: 0, parts: 0,
  });
  const phases = {
    prepare: BASE_BYTES.process + model.peak + eqrBytes,
    decompose: BASE_BYTES.process + model.kept + rowsOnce + eqrBytes + treeObjects + factorBytes + loopsBytes + ssymBytes + decomposing + clipBytes + rowsBytes,
    run,
    result: run + pages + 2 * arrays + nodeLosses + encoding,
  };
  // (#498 PR-B2a, DESIGN §12.5) what building the model used and let go of — its peak less what it keeps, the table files'
  // bytes included — stays in the process for the phases after the build: on macOS the allocator keeps the freed blocks
  // (a full GC frees the arrays and mostly leaves the RSS where it was). Measured there only; elsewhere it may be less.
  // (The ordering rows that are given back do not stay.)
  const resident = model.peak - model.kept - rowsOnce;
  // (ICM, from five seats) the workers' native bytes (ICM_WORKER_NATIVE), from their start to their close: through the run and the
  // result, which holds the run's bytes and more
  const workerBytes = perHolder.slice(1).reduce((s, x) => s + x.bytes + x.base, 0);
  const native = icm ? Math.ceil((ICM_WORKER_NATIVE[spec.seats] ?? 0) * workerBytes) : 0;
  return {
    total: Math.max(phases.prepare, phases.decompose + resident, phases.run + resident, phases.result + resident + native),
    phases,
    resident,
    ...(icm ? { native } : {}),
    holders: perHolder.map((x) => x.bytes + x.base),
    typed: perHolder.map((x) => x.typed), // the typed arrays each holder allocates itself (exact; kernel.js bytes())
    objects: perHolder.map((x) => x.objects), // each holder's tree and part objects (the whole tree in every holder)
    copies: perHolder.map((x) => x.copies), // what a worker receives as a copy, not on shared memory
    arrays: {
      model: model.kept, factors: factorBytes, Ssym: ssymBytes, eqr: eqrBytes, treeObjects, result: arrays, nodeLosses, pages, decomposing, coordinator, header, eqrLabel, encoding,
      ...(icm ? {
        icmFactors: icmFactorBytes, loops: loopsBytes, clip: clipBytes, orderRows: rowsBytes, icmHeader,
      } : {}),
    },
    // what each holder's requests carry in and its answers carry out, as they pass (B11 compares them with the replies)
    messages: perHolder.map((x) => ({ inputs: x.inputs, answers: x.answers })),
    rank: r,
    shared: sharedOnce,
  };
}

/** A bound on the result header's bytes besides its node list (B11 checks it on the widest trees). */
export const HEADER_REST = 4096;

/** The number of classes a decomposition works over (every class may be dealt in the estimate). */
const active = (C) => C;

/** (ICM) The bytes of P2's ordering rows of C classes: 13 Float32 per cell and its scale. */
const orderRowBytes = (C) => C * C * C * (TRIPLE_ORDERINGS * 4 + 8);
