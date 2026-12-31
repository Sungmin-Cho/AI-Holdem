// The value of a given strategy (DESIGN §4.6 evaluateProfile): each seat's EV and best-response gain, and the per-node
// own reach, counterfactual mass and counterfactual value, with nothing updated. Used by the oracles (B2, B9, B13).
// It also gives every edge's counterfactual value (the oracles of #498 PR-B2b read a folded seat's) and, for an ICM
// spec, the three-seat flop clipping figures of the pass.
import { BB } from './spec.js';
import { createPart } from './kernel.js';
import { invalid } from './errors.js';
import { prepareSolve } from './solver.js';
import { rootValues } from './split.js';
import { sumByUnit } from './icm-prep.js';
import { joinUsage } from './labels.js';

const SUM_SLACK = 1e-9;

/**
 * `strategy`: Float64Array, edges x classes in the tree's order (a result's `strategy`); each node's rows add up to 1.
 * Returns { ev, gains, ownReach, cfMass, classValue (nodes x classes), edgeValues (edges x classes), usage, hash }, and
 * for an ICM spec `clip` ([reach mass of the three-seat flop ends, clipped mass, correction]; DESIGN §13.4.6).
 */
export function evaluateProfile(spec, tables, model, strategy, { exact = false, rank = null } = {}) {
  const prep = prepareSolve(spec, tables, model, { exact, rank });
  const { tree, shared } = prep;
  const C = model.classes;
  if (!(strategy instanceof Float64Array) || strategy.length !== tree.edges * C) throw invalid(`a strategy is ${tree.edges * C} numbers`);
  for (const node of tree.nodes) {
    for (let c = 0; c < C; c += 1) {
      let total = 0;
      for (let i = 0; i < node.actions.length; i += 1) {
        const x = strategy[(node.edge0 + i) * C + c];
        if (!(x >= 0 && x <= 1)) throw invalid(`node "${node.history}" class ${c}: ${x} is not a probability`);
        total += x;
      }
      if (!(Math.abs(total - 1) <= SUM_SLACK)) throw invalid(`node "${node.history}" class ${c}: the probabilities add up to ${total}`);
    }
  }
  const take = (part) => {
    part.edgeList.forEach((e, le) => part.average.set(strategy.subarray(e * C, e * C + C), le * C));
  };
  const root = createPart(shared, -1);
  take(root);
  root.forward(root.average, null);
  const units = tree.units.map((_, u) => {
    const part = createPart(shared, u);
    take(part);
    part.forward(part.average, root.inputsFor(u));
    part.leaves();
    part.measure(BB);
    return part;
  });
  root.leaves();
  units.forEach((part, u) => root.addSlots(u, part.out, part.outB));
  root.measure(BB);
  const { gains, ev } = rootValues(root, shared, BB);
  const ownReach = new Float64Array(tree.nodes.length * C);
  const cfMass = new Float64Array(tree.nodes.length * C);
  const classValue = new Float64Array(tree.nodes.length * C);
  const edgeValues = new Float64Array(tree.edges * C);
  for (const part of [root, ...units]) {
    part.edgeList.forEach((e, le) => edgeValues.set(part.T.subarray(le * C, le * C + C), e * C));
    part.nodeList.forEach((k, j) => {
      ownReach.set(part.nodeOutputs.ownReach.subarray(j * C, j * C + C), k * C);
      cfMass.set(part.nodeOutputs.cfMass.subarray(j * C, j * C + C), k * C);
      classValue.set(part.nodeOutputs.classValue.subarray(j * C, j * C + C), k * C);
    });
  }
  return {
    ev,
    gains,
    ownReach,
    cfMass,
    classValue,
    edgeValues,
    usage: joinUsage([root.usage, ...units.map((p) => p.usage)]),
    hash: prep.hash,
    ...(root.floorStats === null ? {} : { floor: [...sumByUnit([{ unit: -1, values: root.floorStats }, ...units.map((part, u) => ({ unit: u, values: part.floorStats }))], 2)] }),
    ...(shared.icm === null ? {} : {
      clip: [...sumByUnit([{ unit: -1, values: root.clipStats }, ...units.map((part, u) => ({ unit: u, values: part.clipStats }))], 3)],
    }),
  };
}
