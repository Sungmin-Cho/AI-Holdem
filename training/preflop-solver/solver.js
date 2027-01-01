// The preflop solver in one thread (DESIGN §4.6): the tree, the model's shared arrays, the order of split.js with a
// transport that holds every unit here. The thread runner (tools/lab-solver-preflop.js) uses prepareSolve and the same
// order with worker threads.
import { BB, checkTables } from './spec.js';
import { buildTree } from './tree.js';
import { endState } from './endstate.js';
import { prepareShared, symmetrizeS } from './kernel.js';
import { decodeFactors, decomposed, encodeFactors, factorsBytes, factorsKey, factorsWanted } from './factors.js';
import { CLIP_WIDTH, clipLists, icmEndsOf } from './icm-prep.js';
import { LOOPS_TERMS, loopsRoom } from './loops.js';
import { allocOn } from './lowrank.js';
import { orderRowsOf } from './model.js';
import { PreflopError, internal, invalid } from './errors.js';
import { specHash } from './identity.js';
import {
  createCore, planSplit, runSync, sameThreadTransport,
} from './split.js';
import { abstractionOf, joinUsage, usageOfEnds } from './labels.js';
import { gatherArrays } from './result.js';
import {
  KERNEL_VERSION, LOWRANK_ICM_VERSION, LOWRANK_TERMS, LOWRANK_VERSION, RESULT_SCHEMA,
} from './versions.js';

const modelFor = (seats) => (seats === 2 ? 'joint2' : seats === 3 ? 'joint3' : 'independent');

/**
 * What the three-seat end states of a tree read: { S, Q } (a main pot of three, a pot of two among three).
 */
export function familiesOf(tree) {
  const families = { S: false, Q: false };
  tree.terminals.forEach((t) => {
    if (t.inSeats.length !== 3) return;
    for (const pot of endState(tree, t).pots) {
      if (pot.eligible.length === 3 && pot.size > 0) families.S = true;
      if (pot.eligible.length === 2 && pot.size > 0) families.Q = true;
    }
  });
  return families;
}

/**
 * What the three-seat end states of a tree read under ICM (#498 PR-B2b, DESIGN §13.5): the S family for the flop ends
 * (the additive realized share), the ordering families for the all-in ends; never Q.
 */
export function icmFamiliesOf(tree) {
  const { flop3, allin3 } = icmEndsOf(tree);
  return { S: flop3, Q: false, orders: allin3 };
}

const isIcm = (spec) => spec.utility?.kind === 'icm';

/**
 * What a solve of `spec` with `model` decomposes, after the checks of its inputs: { tree, families, rank, lowrank }
 * (`lowrank`: the independent model, not exact, with three-seat ends — the factors of `families` at `rank` are read).
 * The thread runner asks it to check the inputs before it admits the memory; prepareSolve decomposes.
 */
export function decompositionOf(spec, tables, model, { exact = false, rank: rankInput = null } = {}) {
  checkTables(spec, tables);
  if (model === null || typeof model !== 'object' || model.kind !== modelFor(spec.seats)) {
    throw invalid(`${spec.seats} seats are solved with the ${modelFor(spec.seats)} model`);
  }
  if (model.kind !== 'independent' && model.seats !== spec.seats) throw invalid('the model has another number of seats');
  if (tables.eqr !== null && tables.eqr.classes !== model.classes) throw invalid('the EQR table has another number of classes than the model');
  const icm = isIcm(spec);
  if (icm !== (model.pairWin !== undefined)) throw invalid(icm ? 'an ICM spec is solved with a model made for ICM' : 'a chip spec is solved with a model made for chip EV');
  // the product's 16 terms, or every class when there are fewer (small synthetic models); tests may set another
  const rank = rankInput === null ? Math.min(LOWRANK_TERMS, model.classes) : rankInput;
  if (!Number.isInteger(rank) || rank < 1 || rank > model.classes) throw invalid(`the decomposition rank is 1 to ${model.classes}`);
  const tree = buildTree(spec, tables);
  const families = icm ? icmFamiliesOf(tree) : familiesOf(tree);
  const three = families.S || families.Q || families.orders === true;
  if (three && model.kind === 'independent' && model.S === null) throw invalid('three seats can reach a showdown, and the model has no three-seat table');
  if (icm && families.orders && model.kind === 'independent' && orderRowsOf(model) === null) {
    throw invalid('three seats can go all-in, and the model has no ordering rows (they are let go once a solve is prepared)');
  }
  return {
    tree, families, rank, lowrank: model.kind === 'independent' && !exact && three,
  };
}

/** A copy of `array` on shared memory. */
function sharedCopy(array, Type) {
  const out = new Type(new SharedArrayBuffer(array.byteLength));
  out.set(array);
  return out;
}

/**
 * Everything a solve reads before its first iteration: the tree, the decomposition (independent model, not exact, with
 * three-seat ends; once, here, whatever the number of workers: DESIGN §4.9), the shared arrays, the spec hash and the
 * label descriptor. `shared`: the factors and the symmetrized S on shared memory, which every worker reads in place.
 * `factors` (#614): { key, bytes }, factors an earlier solve decomposed (factors.js). They are read in place of the decomposition
 * when they are the ones this solve wants; otherwise, and with `bytes` null, it decomposes as ever, and `madeFactors()` gives
 * { key, bytes } of what it made (null when it was not asked for them under their key, or was given them).
 * (ICM, #583) The factors of the product's 16 terms are in the memory of the loops (loops.js), which has a working area for this
 * thread and for each of `threads` workers (`loopsArea(0)`, then from 1); without one (`room` gives null) they are where they were.
 */
export function prepareSolve(spec, tables, model, {
  exact = false, rank: rankInput = null, shared = false, factors: kept = null, threads = 0, room: makeRoom = loopsRoom,
} = {}) {
  const {
    tree, families, rank, lowrank,
  } = decompositionOf(spec, tables, model, { exact, rank: rankInput });
  const icm = isIcm(spec);
  const want = lowrank ? factorsWanted({ kind: model.kind, icm, families, rank, classes: model.classes }) : null;
  const orders = icm ? orderRowsOf(model) : null;
  const key = want === null || kept === null ? null : factorsKey(want, model.identity);
  const room = icm && want !== null && rank === LOOPS_TERMS ? makeRoom({ bytes: factorsBytes(want), areas: threads + 1, classes: model.classes }) : null;
  const loopsArea = (k) => (room === null ? null : room.area(k));
  const alloc = () => (room === null ? allocOn(shared) : room.take());
  const given = key !== null && kept.key === key ? decodeFactors(kept.bytes, want, model, orders, { alloc: alloc() }) : null;
  const F = want === null ? null : given ?? decomposed(want, model, orders, { alloc: alloc() });
  // (`kept` is in no closure: its bytes go with the caller's)
  const made = key !== null && kept.key === key && given === null;
  const madeFactors = () => (made ? { key, bytes: encodeFactors(F, want) } : null);
  // the symmetrized S of the exact mode, once, here (on shared memory for every worker of a threaded solve), so that
  // no holder allocates its own (none when no end has three seats: nothing would read it)
  const C = model.classes;
  const Ssym = model.kind === 'independent' && model.S !== null && families.S && (exact === true || F === null)
    ? symmetrizeS(model, shared ? new Float64Array(new SharedArrayBuffer(C * C * C * 8)) : new Float64Array(C * C * C)) : null;
  // ICM: the clipping lists of the three-seat flop ends, and the ordering rows of the exact mode (DESIGN §13.4.0, §13.4.6)
  const clip = icm && families.S ? clipLists(tree, tables, model, { shared }) : null;
  // (a threaded exact solve copies the rows onto shared memory once, for every worker to read in place)
  const rows = icm && families.orders && model.kind === 'independent' && (exact === true || F === null) ? orderRowsOf(model) : null;
  const orderRows = rows !== null && shared ? Object.freeze({ probs: sharedCopy(rows.probs, Float32Array), scale: sharedCopy(rows.scale, Float64Array) }) : rows;
  const sharedArrays = prepareShared({
    tree, tables, model, exact: exact === true, factors: F, Ssym, ...(icm ? { clip, orderRows, loops: loopsArea(0) } : {}),
  });
  const hash = specHash(spec, tables, model.identity, { exact: exact === true, rank });
  const descriptor = {
    seats: spec.seats,
    shape: spec.tree.shape,
    caps: [...spec.tree.caps.values],
    mode: model.kind,
    sampledTriple: model.sampledTriple === true,
    exact: exact === true,
    rank,
    eqr: tables.eqr === null ? null : { id: tables.eqr.id, status: tables.eqr.status },
    ...(icm ? { utility: 'icm' } : {}),
  };
  const usage = usageOfEnds(tree.terminals.map((t) => ({ kind: t.kind, k: t.inSeats.length })), model.kind);
  return {
    spec, tables, model, tree, shared: sharedArrays, families, lowrank, hash, descriptor, usage, exact: exact === true, rank, factors: F, Ssym,
    clip, orderRows, madeFactors, loopsArea,
  };
}

/**
 * The clipping figures of an ICM result (DESIGN §13.4.6, §13.8): per clipping list (in the order the tree reaches its
 * keys) its cell count and their weight; from the last best-response pass the reach mass of the three-seat flop ends,
 * the part of it on clipped cells and the correction; clippedShare is null when no flop end of three seats is reached.
 */
export function icmClipOf(prep, stats) {
  const keys = prep.clip === null ? [] : prep.clip.keys.map((list) => ({ key: list.key, cells: list.count, weight: list.weight }));
  const [flopMass, clippedMass, correction] = stats === null ? [0, 0, 0] : stats;
  return {
    cells: prep.clip === null ? 0 : prep.clip.cells.length / CLIP_WIDTH,
    keys,
    flopMass,
    clippedMass,
    clippedShare: flopMass > 0 ? clippedMass / flopMass : null,
    correction,
  };
}

/** The result object of a stopped core (DESIGN §4.7). `parts`: the usages of the parts that computed. */
export function buildResult(prep, core, partUsages) {
  const { spec, tables, model, tree } = prep;
  const { state, root } = core;
  if (!state.done) throw internal('the solve has not stopped');
  const C = model.classes;
  const arrays = gatherArrays(tree, C, {
    nodeList: root.nodeList, S: state.rootStrategySum, nodeOutputs: root.nodeOutputs,
  }, state.pages);
  const usage = joinUsage(partUsages);
  return {
    schema: RESULT_SCHEMA,
    hashes: {
      spec: prep.hash,
      tree: tree.hash,
      sizes: tables.sizesHash,
      caps: spec.tree.caps.tableHash ?? null,
      eqr: tables.eqrHash,
      model: { ...model.identity },
      kernel: KERNEL_VERSION,
      lowrank: prep.lowrank ? LOWRANK_VERSION : null,
      ...(isIcm(spec) ? { lowrankIcm: prep.lowrank ? LOWRANK_ICM_VERSION : null } : {}),
    },
    iterations: state.t,
    converged: state.converged,
    gainTarget: spec.gainTarget,
    stopReason: state.converged ? 'converged' : 'maxIterations',
    gains: [...state.gains],
    ev: [...state.ev],
    abstraction: abstractionOf(prep.descriptor, usage),
    nodes: tree.nodes.map((node) => ({ seat: node.seat, history: node.history, actions: [...node.actions] })),
    // ICM only (a chip result has neither key): the utility and the clipping figures
    ...(isIcm(spec) ? { utility: { kind: 'icm', prizes: [...spec.utility.prizes], outcome: spec.utility.outcome }, icmClip: icmClipOf(prep, state.clip) } : {}),
    ...arrays,
  };
}

/** (#626) The request that asks the holders of a stopped core for what the decisions of their units lose (split.js createHolder). */
export function lossesRequest({ state }) {
  if (!state.done) throw new PreflopError('PREFLOP_NOT_DONE', 'the solve has not stopped');
  return { seq: state.seq + 1, kind: 'nodeLosses', iteration: state.t, units: [] };
}

/**
 * (#626) What each node's decision alone loses, of a stopped core, in the tree's order: kernel.js nodeLosses of the root part and of
 * the units, `units` the holders' answers to lossesRequest in any order. Beside the result and never in it: a key of the result would
 * be in its bytes (result.js encodeResult).
 */
export function gatherLosses(tree, { root }, units) {
  const out = new Float64Array(tree.nodes.length);
  const of = new Map(units.map(({ unit, nodeLoss }) => [unit, nodeLoss]));
  for (const [nodes, losses] of [[root.nodeList, root.nodeLosses(BB)], ...tree.units.map((unit, u) => [unit.nodes, of.get(u)])]) {
    if (!(losses instanceof Float64Array) || losses.length !== nodes.length) throw internal('the losses of a part are not a double for each of its nodes');
    nodes.forEach((k, j) => { out[k] = losses[j]; });
  }
  return out;
}

/**
 * The solver in this thread. `trace` (tests only, DESIGN §4.10 B1): called after each iteration with
 * { iteration, sigma, values } — copies of the strategy before the update and of every edge's action values
 * (edges x C, the tree's order). It changes no value and goes into no result or hash. The values are read before a
 * part's backward pass has carried up the values of a seat's own later decisions, so they are the action values only
 * on trees where no seat decides twice on a path: the pushfold shape that B1 compares with P2.
 */
export function createPreflopSolver(spec, tables, model, { exact = false, rank = null, trace = null, factors = null, room } = {}) {
  const prep = prepareSolve(spec, tables, model, { exact, rank, factors, room });
  const plan = planSplit(prep.tree, { threads: 0 });
  const transport = sameThreadTransport(prep.shared, plan, { bb: BB });
  const observe = trace === null ? null : traceCollector(prep, trace);
  const core = createCore(prep.shared, plan, {
    maxIterations: spec.maxIterations, gainTarget: spec.gainTarget, bb: BB, beforeUpdate: observe?.part ?? null,
  });
  if (observe !== null) transport.holder.beforeUpdate = observe.part;
  let broken = null;
  let finished = null;
  const guard = () => {
    if (broken !== null) throw broken;
  };
  return {
    step(k) {
      guard();
      if (!Number.isInteger(k) || k < 1) throw new RangeError('step needs a whole number of iterations of at least 1');
      try {
        for (let left = k; left > 0 && !core.state.done; left -= 1) {
          runSync(core.iteration(), transport);
          if (observe !== null) observe.flush(core.state.t);
        }
      } catch (error) {
        broken = error instanceof PreflopError ? error : internal(String(error?.message ?? error));
        throw broken;
      }
      return { iterations: core.state.t, done: core.state.done, converged: core.state.converged };
    },
    progress() {
      guard();
      return {
        iterations: core.state.t, maxIterations: spec.maxIterations, gains: core.state.gains === null ? null : [...core.state.gains], converged: core.state.converged, done: core.state.done,
      };
    },
    result() {
      guard();
      if (!core.state.done) throw new PreflopError('PREFLOP_NOT_DONE', 'the solve has not stopped');
      if (finished === null) {
        finished = buildResult(prep, core, [core.root.usage, ...[...transport.holder.parts.values()].map((p) => p.usage)]);
      }
      return copyResult(finished);
    },
    /** What each node's decision alone loses (gatherLosses), once the solve has stopped. */
    nodeLosses() {
      guard();
      return gatherLosses(prep.tree, core, transport.send(lossesRequest(core)).units);
    },
    hash: prep.hash,
    tree: prep.tree,
    factors: prep.madeFactors,
    /** Whether the holders run the loops of loops.js in WebAssembly (one holder here). */
    loops: () => [prep.shared.loops !== null],
  };
}

/** A result is the caller's: fresh arrays every call. */
export function copyResult(result) {
  return {
    ...result,
    hashes: { ...result.hashes, model: { ...result.hashes.model } },
    gains: [...result.gains],
    ev: [...result.ev],
    abstraction: [...result.abstraction],
    nodes: result.nodes.map((node) => ({ ...node, actions: [...node.actions] })),
    strategy: Float64Array.from(result.strategy),
    ownReach: Float64Array.from(result.ownReach),
    cfMass: Float64Array.from(result.cfMass),
    classValue: Float64Array.from(result.classValue),
    ...(result.utility === undefined ? {} : { utility: { ...result.utility, prizes: [...result.utility.prizes] } }),
    ...(result.icmClip === undefined ? {} : { icmClip: { ...result.icmClip, keys: result.icmClip.keys.map((k) => ({ ...k })) } }),
  };
}

/** The test-only trace: each part's sigma and action values before its update, gathered into the tree's order. */
function traceCollector(prep, trace) {
  const { tree, shared } = prep;
  const { C, mu } = shared;
  const sigma = new Float64Array(tree.edges * C);
  const values = new Float64Array(tree.edges * C);
  return {
    part(p) {
      p.edgeList.forEach((e, le) => {
        for (let c = 0; c < C; c += 1) {
          sigma[e * C + c] = p.sigma[le * C + c];
          values[e * C + c] = p.T[le * C + c] + mu[c] * p.Ts[le];
        }
      });
    },
    flush(iteration) {
      trace({ iteration, sigma: Float64Array.from(sigma), values: Float64Array.from(values) });
    },
  };
}
