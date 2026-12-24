// The order of split.js in this thread with several holders (as many as the thread runner would have workers), and a
// transport that may rearrange or change the answers (#498 PR-A, DESIGN §4.10 B5 and B11).
import { BB } from '../../training/preflop-solver/spec.js';
import { buildResult, prepareSolve } from '../../training/preflop-solver/solver.js';
import {
  createCore, createHolder, planSplit, runSync,
} from '../../training/preflop-solver/split.js';

/**
 * A solve whose units are held by `planSplit(tree, { threads })` holders in this thread. `arrange(units, request)`
 * reorders the units of an answer; `tamper(reply, request)` may change it (it returns the reply to give); `log`
 * receives [seq, kind, iteration] of every request. Returns { prep, plan, core, holders, step(k), result() }.
 */
export function splitSolve(spec, tables, model, {
  exact = false, rank = null, threads = 0, arrange = null, tamper = null, log = null,
} = {}) {
  const prep = prepareSolve(spec, tables, model, { exact, rank });
  const plan = planSplit(prep.tree, { threads });
  const holders = plan.assignment.map((units) => createHolder(prep.shared, units, { bb: BB }));
  const core = createCore(prep.shared, plan, { maxIterations: spec.maxIterations, gainTarget: spec.gainTarget, bb: BB });
  const transport = {
    send(request) {
      if (log !== null) log.push([request.seq, request.kind, request.iteration]);
      let units = holders.flatMap((holder) => holder.handle(request).units);
      if (arrange !== null) units = arrange(units, request);
      const reply = {
        seq: request.seq, kind: request.kind, iteration: request.iteration, units,
      };
      return tamper === null ? reply : tamper(reply, request);
    },
  };
  return {
    prep,
    plan,
    core,
    holders,
    step(k = Infinity) {
      for (let left = k; left > 0 && !core.state.done; left -= 1) runSync(core.iteration(), transport);
    },
    result() {
      const usages = [core.root.usage, ...holders.flatMap((holder) => [...holder.parts.values()].map((p) => p.usage))];
      return buildResult(prep, core, usages);
    },
  };
}

/** A fixed shuffle of an answer's units (xorshift32 from `seed`, Fisher-Yates). */
export function shuffled(seed) {
  let x = seed >>> 0 || 1;
  const next = () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x;
  };
  return (units) => {
    const out = [...units];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = next() % (i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
}
