// Fixtures of the ICM oracles (#498 PR-B2b, DESIGN §13.10): ICM specs, the reference's view of a model with its pair
// rows and prizes (preflop-reference.mjs icmNetsOf), class tuples, and a synthetic EQR table whose three-seat realized
// shares clip at 0.
import { resolveSpec } from '../../training/preflop-solver/spec.js';
import { buildEqrTable } from '../../training/preflop-solver/eqr.js';

export const OUTCOME = 'icm-outcome-v1';
export const icmUtility = (prizes) => ({ kind: 'icm', prizes: [...prizes], outcome: OUTCOME });

/** The largest |a[i] - b[i]|; Infinity when the lengths differ or a number is not finite. */
export const maxDiff = (a, b) => {
  if (a.length !== b.length) return Infinity;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return Infinity;
    d = Math.max(d, Math.abs(a[i] - b[i]));
  }
  return d;
};

/**
 * A spec of `stacks` (`eqr`: null for 'none', or a table built here) with `prizes` (null: chip EV). `shape` 'pushfold'
 * takes `cap` (every level). `gainTarget` null: the spec's default.
 */
export function icmSpec({
  stacks, ante = 100, eqr = null, prizes = null, maxIterations = 50, gainTarget = 1e-12, shape = 'standard', cap = null,
}) {
  return resolveSpec({
    schema: 1,
    seats: stacks.length,
    stacks: [...stacks],
    ante,
    eqr: eqr === null ? 'none' : { id: eqr.id, hash: eqr.hash },
    maxIterations,
    ...(gainTarget === null ? {} : { gainTarget }),
    ...(shape === 'pushfold' ? { tree: { shape, caps: new Array(4).fill(cap ?? Math.min(stacks.length, 3)) } } : {}),
    ...(prizes === null ? {} : { utility: icmUtility(prizes) }),
  }, eqr === null ? {} : { eqrTable: eqr });
}

/** A synthetic EQR table (the oracle test's), or with `clip` one whose strong classes realize far more than the weak. */
export function syntheticEqr(C, seed, { clip = false } = {}) {
  if (clip) {
    return buildEqrTable({
      id: `clip-${C}-${seed}`, status: 'test', position: 0.45, classes: C, playByClass: Array.from({ length: C }, (_, c) => (c === 0 ? -0.49 : 0.49)),
    });
  }
  return buildEqrTable({
    id: `syn-${C}-${seed}`, status: 'test', position: 0.1, classes: C, playByClass: Array.from({ length: C }, (_, c) => ((c * 7 + seed) % 9) / 30 - 0.13),
  });
}

/** The dealt class tuples of a joint model with their weights. */
export function jointTuples(model, seats) {
  const C = model.classes;
  const out = [];
  if (seats === 2) {
    for (let a = 0; a < C; a += 1) for (let b = 0; b < C; b += 1) if (model.pairW[a * C + b] > 0) out.push({ cls: [a, b], w: model.pairW[a * C + b] });
    return out;
  }
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) {
        const w = model.W3[(a * C + b) * C + c];
        if (w > 0) out.push({ cls: [a, b, c], w });
      }
    }
  }
  return out;
}

/** Every class tuple of the independent model with the product of its marginals. */
export function independentTuples(m, seats) {
  const C = m.length;
  const out = [];
  const cls = new Array(seats).fill(0);
  const visit = (s, w) => {
    if (s === seats) { out.push({ cls: [...cls], w }); return; }
    for (let c = 0; c < C; c += 1) {
      if (m[c] === 0) continue;
      cls[s] = c;
      visit(s + 1, w * m[c]);
    }
  };
  visit(0, 1);
  return out;
}

const equityOfRow = (row) => row[0] + 0.5 * row[1];

/** The reference's view of a joint bundle (`prizes` null: chip EV). */
export function jointReference(bundle, seats, eqr, prizes) {
  return {
    kind: seats === 2 ? 'joint2' : 'joint3',
    pairEquity: (a, b) => equityOfRow(bundle.pair.outcomes(a, b)),
    pairRow: (a, b) => bundle.pair.outcomes(a, b),
    flopAfterFold3: (a, b) => equityOfRow(bundle.pair.outcomes(a, b)),
    tripleRow: (a, b, c) => bundle.triple.outcomes(a, b, c),
    eqr: eqr === null ? null : eqr.definition,
    ...(prizes === null ? {} : { prizes: [...prizes] }),
  };
}

/** The reference's view of P2's independent snapshot. */
export function independentReference(snapshot, eqr, prizes) {
  const C = snapshot.weight.length;
  return {
    kind: 'independent',
    pairEquity: (a, b) => snapshot.pair[(a * C + b) * 3] + 0.5 * snapshot.pair[(a * C + b) * 3 + 1],
    pairRow: (a, b) => [0, 1, 2].map((o) => snapshot.pair[(a * C + b) * 3 + o]),
    tripleRow: (a, b, c) => {
      const cell = (a * C + b) * C + c;
      return Array.from({ length: 13 }, (_, o) => snapshot.triple.probs[cell * 13 + o] * snapshot.triple.scale[cell]);
    },
    eqr: eqr === null ? null : eqr.definition,
    ...(prizes === null ? {} : { prizes: [...prizes] }),
  };
}

/** Every action with probability 1/A, but `pin(node, c, i)` (a number or undefined) for the rows it names. */
export function profileOf(tree, C, pin = () => undefined) {
  const strategy = new Float64Array(tree.edges * C);
  for (const node of tree.nodes) {
    const A = node.actions.length;
    for (let c = 0; c < C; c += 1) {
      const pinned = node.actions.map((_, i) => pin(node, c, i));
      if (pinned.every((x) => x === undefined)) {
        for (let i = 0; i < A; i += 1) strategy[(node.edge0 + i) * C + c] = 1 / A;
        continue;
      }
      for (let i = 0; i < A; i += 1) strategy[(node.edge0 + i) * C + c] = pinned[i] ?? 0;
    }
  }
  return strategy;
}
