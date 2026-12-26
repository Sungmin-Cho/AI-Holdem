// The memory of a preflop solve before it is made (DESIGN §4.9), pure. estimatePreflopBytes counts, for each phase of
// a solve, the bytes alive at once (with what earlier phases left alive) and returns the largest: a caller checks it
// against its allowance before it reads a table or builds a model, and starts nothing when it is short.
//
// Typed arrays are counted exactly: a part and the shared arrays of a thread report the counts that size them
// (kernel.js footprint), and partBytes / sharedBytes turn those counts into bytes for any number of classes. The
// counts of a solve are taken from the same tree run once with one class (its caches fill as a real pass fills them,
// key for key; a real pass with a class of no reach allocates no more). JS objects (the tree, the end states, the
// prepared nodes) and each thread's base are constants per element, measured on this machine and rounded up.
import { BB } from './spec.js';
import { buildTree } from './tree.js';
import { createPart, prepareShared } from './kernel.js';
import { familiesOf } from './solver.js';
import { planSplit } from './split.js';
import { invalid } from './errors.js';
import { LOWRANK_TERMS } from './versions.js';
import { HASH_CHUNK_BYTES, canonicalJson } from './identity.js';

export const BASE_BYTES = Object.freeze({ process: 64 * 1024 ** 2, worker: 24 * 1024 ** 2 });
// JS objects, per element (measured with Node 26 on trees of 2 to 9 seats, rounded up): every thread's copy of the
// tree and its end states, and what each part prepares for its nodes, end states and forced folds
export const OBJECT_BYTES = Object.freeze({
  treeNode: 750, treeTerminal: 750, treeForced: 520, ends: 560, partNode: 350, partTerminal: 350, partForced: 120, part: 24576,
});
const TRIPLE_ORDERINGS = 13;
const PAIR_ORDERINGS = 3;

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
  return b;
}

/** The bytes of a thread's own shared arrays from their footprint counts (kernel.js prepareShared footprint). */
export function sharedBytes(fp, C) {
  let b = 4 * fp.edges + 8 * C + (fp.joint ? 8 * C : 0);
  if (fp.weight2) b += 2 * 8 * C * C;
  b += fp.matrices * 2 * 8 * C * C + fp.pairShare3 * 8 * C * C;
  if (fp.ownSsym) b += 8 * C * C * C;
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

/** A one-class model of `kind` (the same arrays, length 1) to count a tree's caches with. */
function oneClassModel(kind) {
  const of = (x) => Float64Array.of(x);
  if (kind === 'joint2') return { kind, seats: 2, classes: 1, pairW: of(1), pairE: of(0.5) };
  if (kind === 'joint3') {
    return {
      kind, seats: 3, classes: 1, pairW: of(1), pairE: of(0.5), W3: of(1), WS: [of(1 / 3), of(1 / 3), of(1 / 3)], WQ01: of(0.5), WQ02: of(0.5), WQ12: of(0.5),
    };
  }
  return {
    kind, classes: 1, m: of(1), pairE: of(0.5), S: of(1 / 3), Q: of(0.5),
  };
}

/**
 * The footprints of every holder of a split: the coordinator (the root part, and every unit when it holds them) and
 * each worker. A one-class solve runs one iteration and one best-response pass, each holder with its own shared arrays.
 */
function holderFootprints(spec, tables, kind, { threads, lowrank }) {
  const tree = buildTree(spec, tables);
  const model = oneClassModel(kind);
  const eqr = tables.eqr === null ? null : { ...tables.eqr, classes: 1, R: new Float64Array(tables.eqr.R.length / tables.eqr.classes).fill(1) };
  const families = familiesOf(tree);
  const factors = lowrank ? {
    r: 1, classes: 1, U: families.S ? Float64Array.of(1) : null, lam: families.S ? Float64Array.of(1 / 3) : null, P: families.Q ? Float64Array.of(1) : null, Qr: families.Q ? Float64Array.of(1) : null, sig: families.Q ? Float64Array.of(0.5) : null,
  } : null;
  const plan = planSplit(tree, { threads });
  const lists = threads === 0 ? [tree.units.map((_, u) => u)] : [[], ...plan.assignment];
  // one shared per holder, its parts; the coordinator (first) also holds the root part
  const holders = lists.map((units, h) => {
    const shared = prepareShared({
      tree, tables: { ...tables, eqr }, model, exact: !lowrank, factors, Ssym: kind === 'independent' && !lowrank ? Float64Array.of(1 / 3) : null,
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

/** The model's bytes as kept, and the peak while it is built, for a descriptor (DESIGN §4.9 phase 1). */
export function modelBytes({
  kind, classes: C, source, triple, tableBytes = {},
}) {
  const C2 = C * C;
  const C3 = C2 * C;
  const files = (tableBytes.pair ?? 0) + (tableBytes.triple ?? 0);
  // a content identity hashes the raw rows a chunk at a time (identity.js float64LeStream)
  const hashing = source === 'content' ? HASH_CHUNK_BYTES : 0;
  // the pair source's dealt cells (one byte each) live while a joint model is built
  const dealt = C2;
  if (kind === 'joint2') {
    const kept = 2 * 8 * C2;
    return { kept, shared: 0, peak: files + kept + dealt + (source === 'content' ? 4 * 8 * C2 + hashing : 0) };
  }
  if (kind === 'joint3') {
    const tensors = 7 * 8 * C3;
    const kept = 2 * 8 * C2 + tensors;
    const building = dealt + TRIPLE_ORDERINGS * 8 * C3 + (source === 'content' ? (1 + TRIPLE_ORDERINGS) * 8 * C3 + 4 * 8 * C2 + hashing : 0);
    return { kept, shared: tensors, peak: files + kept + building };
  }
  // independent: P2's model, its snapshot (P2's is let go once it is made), then this model from the snapshot; P2
  // keeps two class vectors (the marginal and the weights as given)
  const p2 = (triple ? TRIPLE_ORDERINGS * 4 * C3 + 8 * C3 : 0) + PAIR_ORDERINGS * 8 * C2 + 2 * 8 * C;
  const families = triple ? 2 * 8 * C3 : 0;
  const kept = families + 8 * C2 + 8 * C;
  return { kept, shared: families, peak: files + Math.max(2 * p2, p2 + kept + hashing) };
}

/**
 * The bytes of a solve, phase by phase, and their largest (`total`). `descriptor`: what is known before any table is
 * read: { kind: 'joint2' | 'joint3' | 'independent', classes, source: 'tables' | 'content', triple (independent: the
 * model has a three-seat table), tableBytes: { pair, triple } (the files the caller reads) }. `threads` as planSplit.
 */
export function estimatePreflopBytes(spec, tables, descriptor, { threads = 0, exact = false, rank = null } = {}) {
  const { kind, classes: C } = descriptor;
  if (!['joint2', 'joint3', 'independent'].includes(kind) || !Number.isInteger(C) || C < 1) throw invalid('a model descriptor');
  const r = rank === null ? Math.min(LOWRANK_TERMS, C) : rank;
  const families = familiesOf(buildTree(spec, tables));
  const three = families.S || families.Q;
  const lowrank = kind === 'independent' && !exact && three;
  const { tree, holders } = holderFootprints(spec, tables, kind, { threads, lowrank });
  const model = modelBytes(descriptor);
  const factorBytes = lowrank ? ((families.S ? 1 : 0) + 2 * (families.Q ? 1 : 0)) * 8 * C * C * r + ((families.S ? 1 : 0) + (families.Q ? 1 : 0)) * 8 * C * r : 0;
  const ssymBytes = kind === 'independent' && families.S && !lowrank ? 8 * C * C * C : 0;
  const n = active(C);
  // one owner's decomposition at a time (lowrank.js topSingular, the larger of the two): its n x n matrix; the block
  // and A^T times the block (2 x p vectors of n); the packed input and output of the blocked products (2 x n x p) and
  // their running sums (p); the projected matrix, its Jacobi copy and rotations (3 x p^2) and values (p); the left and
  // right vectors kept (2 x r of n), their values (r) and one product (n); the owner lists (2 x C)
  const vectors = Math.min(n, r + 8);
  const kept = Math.min(r, n);
  const decomposing = lowrank
    ? 8 * n * n + 8 * (4 * n * vectors + 2 * vectors + 3 * vectors ** 2 + 2 * kept * n + kept + n) + 2 * 8 * C : 0;
  const eqrBytes = tables.eqr === null ? 0 : tables.eqr.R.byteLength;
  // the run: the model's (shared) arrays, factors and Ssym once; each holder its base, objects, shared and parts
  const width = kind === 'independent' ? C + 1 : C;
  // the coordinator's own arrays besides the root part: the class weights of every seat and the plan's holder of each unit
  const coordinator = 8 * spec.seats * C + 4 * tree.units.length;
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
    const answers = holder.parts.reduce((s, p) => s + 2 * answerBytes(p.footprint(), C), 0);
    bytes += inputs + answers;
    // a worker's copies of what is not on shared memory (DESIGN §4.9): the EQR grid and the model's small arrays (the
    // pair W and e of a joint model; the marginal and the pair e of an independent one)
    const copies = h > 0 ? eqrBytes + (kind === 'independent' ? 8 * C * C + 8 * C : 2 * 8 * C * C) : 0;
    bytes += copies;
    return {
      bytes, typed, base: h === 0 ? BASE_BYTES.process : BASE_BYTES.worker, inputs, answers, objects, copies,
    };
  });
  const sharedOnce = model.kept + factorBytes + ssymBytes + eqrBytes;
  // with workers, the coordinator also holds every request's inputs and every answer as it arrives
  const coordinatorMessages = holders.length > 1
    ? tree.units.reduce((s, unit) => s + 8 * unit.entryLasts.filter((e) => e >= 0).length * width, 0)
      + holders.slice(1).reduce((s, holder) => s + holder.parts.reduce((t, p) => t + 2 * answerBytes(p.footprint(), C), 0), 0)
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
  // the header is canonical JSON: its node list is known from the tree, and so is the one label whose length the
  // table decides (`eqr-<id>-<status>`, counted at three bytes per UTF-16 unit: the most either the string or its UTF-8
  // bytes take); the rest (hashes, gains, the other labels) is under HEADER_REST bytes. encodeResult holds it three
  // times at once (the string, its UTF-8 bytes and their copy in the output) beside the blocks.
  const eqrLabel = tables.eqr === null ? 0 : 3 * canonicalJson(`eqr-${tables.eqr.id}-${tables.eqr.status}`).length;
  const header = canonicalJson(tree.nodes.map((node) => ({ seat: node.seat, history: node.history, actions: [...node.actions] }))).length + eqrLabel + HEADER_REST;
  const encoding = 12 + 3 * header + arrays;
  // the decomposition and the symmetrized S: in the coordinator, before any worker starts (DESIGN §4.9), with the EQR
  // table and its tree
  const treeObjects = objectBytes(tree, {
    nodes: 0, terminals: 0, forced: 0, parts: 0,
  });
  const phases = {
    prepare: BASE_BYTES.process + model.peak + eqrBytes,
    decompose: BASE_BYTES.process + model.kept + eqrBytes + treeObjects + factorBytes + ssymBytes + decomposing,
    run,
    result: run + pages + 2 * arrays + encoding,
  };
  // (#498 PR-B2a, DESIGN §12.5) what building the model used and let go of — its peak less what it keeps, the table files'
  // bytes included — stays in the process for the phases after the build: on macOS the allocator keeps the freed blocks
  // (a full GC frees the arrays and mostly leaves the RSS where it was). Measured there only; elsewhere it may be less.
  const resident = model.peak - model.kept;
  return {
    total: Math.max(phases.prepare, phases.decompose + resident, phases.run + resident, phases.result + resident),
    phases,
    resident,
    holders: perHolder.map((x) => x.bytes + x.base),
    typed: perHolder.map((x) => x.typed), // the typed arrays each holder allocates itself (exact; kernel.js bytes())
    objects: perHolder.map((x) => x.objects), // each holder's tree and part objects (the whole tree in every holder)
    copies: perHolder.map((x) => x.copies), // what a worker receives as a copy, not on shared memory
    arrays: {
      model: model.kept, factors: factorBytes, Ssym: ssymBytes, eqr: eqrBytes, treeObjects, result: arrays, pages, decomposing, coordinator, header, eqrLabel, encoding,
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
