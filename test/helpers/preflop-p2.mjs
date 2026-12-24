// Comparing a preflop solve of the pushfold shape with P2's push/fold solvers (#498 PR-A, DESIGN §4.10 B1).
//
// A pushfold node of the preflop tree is matched to P2's node by seat and decision bits: P2's history lists every
// earlier seat as 0 (out) or 1 (in); the preflop history lists their moves ('f' out, 'a' or 'c' in). The in action is
// the node's second edge (the first is the fold).
import { createPreflopSolver } from '../../training/preflop-solver/solver.js';

export const p2History = (history) => (history === '' ? '' : history.split(' ').map((move) => (move.endsWith('f') ? '0' : '1')).join(''));

/** P2 key `${seat}:${bits}` of every preflop node, and the in-edge of each. */
export function nodeMap(tree) {
  return tree.nodes.map((node) => ({ key: `${node.seat}:${p2History(node.history)}`, seat: node.seat, history: node.history, inEdge: node.edge0 + 1, foldEdge: node.edge0 }));
}

/** |a - b|, or Infinity when either is not finite (a NaN must not pass a `<=` check by comparing false). */
const gap = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) : Infinity);

/**
 * The largest differences between a preflop result and a P2 result: { strategy, gains, matched, missing }.
 * `missing` lists P2 nodes with no preflop node (and the other way round). The class count is P2's (the length of its
 * rows), never the result's: a result with a class left out, or with no strategy, is a strategy difference of Infinity.
 */
export function compareWithP2(tree, result, p2) {
  const C = p2.nodes.length === 0 ? 0 : p2.nodes[0].act.length;
  const shaped = C > 0 && p2.nodes.every((node) => node.act.length === C) && result.strategy.length === tree.edges * C;
  const map = nodeMap(tree);
  const byKey = new Map(map.map((x) => [x.key, x]));
  let strategy = 0;
  let worst = null;
  const missing = [];
  for (const node of p2.nodes) {
    const x = byKey.get(node.key);
    if (x === undefined) { missing.push(node.key); continue; }
    for (let c = 0; c < C; c += 1) {
      // both actions: the fold is 1 - P2's in probability
      for (const [edge, want, action] of [[x.inEdge, node.act[c], 'in'], [x.foldEdge, 1 - node.act[c], 'fold']]) {
        const d = gap(result.strategy[edge * C + c], want);
        if (d > strategy) { strategy = d; worst = { key: node.key, cls: c, action }; }
      }
    }
  }
  if (!shaped) strategy = Infinity;
  const p2Keys = new Set(p2.nodes.map((n) => n.key));
  for (const x of map) if (!p2Keys.has(x.key)) missing.push(`preflop ${x.key}`);
  const gains = result.gains.length === p2.gains.length ? Math.max(...result.gains.map((g, s) => gap(g, p2.gains[s]))) : Infinity;
  return {
    strategy, worst, gains, matched: p2.nodes.length - missing.length, missing,
  };
}

/**
 * The preflop averages at every iteration from a trace (pushfold: a seat decides once on a path, so its own reach at
 * its node is 1 and the strategy sum of the in action is the discounted sum of its sigma).
 */
export function averagesFromTrace(traces, tree, C) {
  const map = nodeMap(tree);
  const sumIn = new Float64Array(map.length * C);
  const sumOut = new Float64Array(map.length * C);
  return traces.map(({ iteration: t, sigma }) => {
    const decay = ((t - 1) * (t - 1)) / (t * t);
    const avg = new Map();
    map.forEach((x, k) => {
      const row = new Float64Array(C);
      for (let c = 0; c < C; c += 1) {
        const i = k * C + c;
        sumIn[i] = sumIn[i] * decay + sigma[x.inEdge * C + c];
        sumOut[i] = sumOut[i] * decay + sigma[x.foldEdge * C + c];
        const total = sumIn[i] + sumOut[i];
        row[c] = total > 0 ? sumIn[i] / total : 0.5;
      }
      avg.set(x.key, row);
    });
    return avg;
  });
}

/**
 * The first iteration at which the averages differ by more than `tolerance`: { iteration, key, seat, history, cls,
 * p2, preflop, valueGap } with the preflop solver's two action values' difference (in minus fold) at that iteration,
 * or null. `p2At(t)` returns P2's average (key -> row) after t iterations.
 */
export function firstDivergence({ tree, traces, p2At, tolerance = 1e-9 }) {
  const C = traces[0].sigma.length / tree.edges;
  const map = nodeMap(tree);
  const averages = averagesFromTrace(traces, tree, C);
  for (let i = 0; i < traces.length; i += 1) {
    const p2 = p2At(traces[i].iteration);
    for (const x of map) {
      const mine = averages[i].get(x.key);
      const theirs = p2.get(x.key);
      if (theirs === undefined) continue;
      for (let c = 0; c < C; c += 1) {
        if (Math.abs(mine[c] - theirs[c]) > tolerance) {
          const { values } = traces[i];
          return {
            iteration: traces[i].iteration, key: x.key, seat: x.seat, history: x.history, cls: c, p2: theirs[c], preflop: mine[c],
            valueGap: values[x.inEdge * C + c] - values[x.foldEdge * C + c],
          };
        }
      }
    }
  }
  return null;
}

export const describeDivergence = (d) => (d === null ? 'no divergence found iteration by iteration'
  : `first divergence at iteration ${d.iteration}: seat ${d.seat} history "${d.history}" class ${d.cls}: P2 ${d.p2}, preflop ${d.preflop}; the two action values differ by ${d.valueGap}`);

/** Solve both and compare; on a difference, find the first diverging iteration with fresh P2 solvers (B1). */
export function solveBoth({ spec, tables, model, p2Spec, makeP2, tolerance = 1e-9 }) {
  const traces = [];
  const solver = createPreflopSolver(spec, tables, model, { exact: true, trace: (x) => traces.push(x) });
  solver.step(spec.maxIterations);
  const result = solver.result();
  const p2 = makeP2(p2Spec);
  p2.step(p2Spec.maxIterations);
  const p2Result = p2.result();
  const diff = compareWithP2(solver.tree, result, p2Result);
  let divergence = null;
  if (diff.strategy > tolerance || diff.gains > tolerance) {
    divergence = firstDivergence({
      tree: solver.tree,
      traces,
      tolerance,
      p2At: (t) => {
        const fresh = makeP2({ ...p2Spec, maxIterations: t });
        fresh.step(t);
        return new Map(fresh.result().nodes.map((node) => [node.key, node.act]));
      },
    });
  }
  return {
    solver, result, p2Result, diff, divergence, traces,
  };
}
