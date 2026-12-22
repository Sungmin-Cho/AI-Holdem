// The preflop solver in one thread (DESIGN §4.6): the tree, the model's shared arrays, the order of split.js with a
// transport that holds every unit here. The thread runner (tools/lab-solver-preflop.js) uses prepareSolve and the same
// order with worker threads.
import { BB, checkTables } from './spec.js';
import { buildTree } from './tree.js';
import { endState } from './endstate.js';
import { prepareShared, symmetrizeS } from './kernel.js';
import { decompose } from './lowrank.js';
import { PreflopError, internal, invalid } from './errors.js';
import { specHash } from './identity.js';
import {
  createCore, planSplit, runSync, sameThreadTransport,
} from './split.js';
import { abstractionOf, joinUsage, usageOfEnds } from './labels.js';
import { gatherArrays } from './result.js';
import { KERNEL_VERSION, LOWRANK_TERMS, LOWRANK_VERSION, RESULT_SCHEMA } from './versions.js';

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
 * What a solve of `spec` with `model` decomposes, after the checks of its inputs: { tree, families, rank, lowrank }
 * (`lowrank`: the independent model, not exact, with three-seat ends — the factors of `families` at `rank` are read).
 * The thread runner asks it before its workers compute the factors (each a range of owner classes).
 */
export function decompositionOf(spec, tables, model, { exact = false, rank: rankInput = null } = {}) {
  checkTables(spec, tables);
  if (model === null || typeof model !== 'object' || model.kind !== modelFor(spec.seats)) {
    throw invalid(`${spec.seats} seats are solved with the ${modelFor(spec.seats)} model`);
  }
  if (model.kind !== 'independent' && model.seats !== spec.seats) throw invalid('the model has another number of seats');
  if (tables.eqr !== null && tables.eqr.classes !== model.classes) throw invalid('the EQR table has another number of classes than the model');
  // the product's 16 terms, or every class when there are fewer (small synthetic models); tests may set another
  const rank = rankInput === null ? Math.min(LOWRANK_TERMS, model.classes) : rankInput;
  if (!Number.isInteger(rank) || rank < 1 || rank > model.classes) throw invalid(`the decomposition rank is 1 to ${model.classes}`);
  const tree = buildTree(spec, tables);
  const families = familiesOf(tree);
  const three = families.S || families.Q;
  if (three && model.kind === 'independent' && model.S === null) throw invalid('three seats can reach a showdown, and the model has no three-seat table');
  return {
    tree, families, rank, lowrank: model.kind === 'independent' && !exact && three,
  };
}

/**
 * Everything a solve reads before its first iteration: the tree, the decomposition (independent model, not exact, with
 * three-seat ends), the shared arrays, the spec hash and the label descriptor. `factors` may be given (computed apart,
 * e.g. by threads); it must be the decomposition of this model with this rank.
 */
export function prepareSolve(spec, tables, model, {
  exact = false, rank: rankInput = null, factors = null, shared = false,
} = {}) {
  const {
    tree, families, rank, lowrank,
  } = decompositionOf(spec, tables, model, { exact, rank: rankInput });
  let F = null;
  if (lowrank) {
    F = factors === null ? decompose(model, { rank, families, shared }) : factors;
    if (F.r !== rank || F.classes !== model.classes || (families.S && F.U === null) || (families.Q && F.P === null)) throw internal('the factors are not this decomposition');
  }
  // the symmetrized S of the exact mode, once, here (on shared memory for every worker of a threaded solve), so that
  // no holder allocates its own (none when no end has three seats: nothing would read it)
  const C = model.classes;
  const Ssym = model.kind === 'independent' && model.S !== null && families.S && (exact === true || F === null)
    ? symmetrizeS(model, shared ? new Float64Array(new SharedArrayBuffer(C * C * C * 8)) : new Float64Array(C * C * C)) : null;
  const sharedArrays = prepareShared({
    tree, tables, model, exact: exact === true, factors: F, Ssym,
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
  };
  const usage = usageOfEnds(tree.terminals.map((t) => ({ kind: t.kind, k: t.inSeats.length })), model.kind);
  return {
    spec, tables, model, tree, shared: sharedArrays, families, lowrank, hash, descriptor, usage, exact: exact === true, rank, factors: F, Ssym,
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
    },
    iterations: state.t,
    converged: state.converged,
    gainTarget: spec.gainTarget,
    stopReason: state.converged ? 'converged' : 'maxIterations',
    gains: [...state.gains],
    ev: [...state.ev],
    abstraction: abstractionOf(prep.descriptor, usage),
    nodes: tree.nodes.map((node) => ({ seat: node.seat, history: node.history, actions: [...node.actions] })),
    ...arrays,
  };
}

/**
 * The solver in this thread. `trace` (tests only, DESIGN §4.10 B1): called after each iteration with
 * { iteration, sigma, values } — copies of the strategy before the update and of every edge's action values
 * (edges x C, the tree's order). It changes no value and goes into no result or hash. The values are read before a
 * part's backward pass has carried up the values of a seat's own later decisions, so they are the action values only
 * on trees where no seat decides twice on a path: the pushfold shape that B1 compares with P2.
 */
export function createPreflopSolver(spec, tables, model, { exact = false, rank = null, trace = null } = {}) {
  const prep = prepareSolve(spec, tables, model, { exact, rank });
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
    hash: prep.hash,
    tree: prep.tree,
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
