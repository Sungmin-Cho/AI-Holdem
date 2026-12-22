// Per-class decomposition of the three-way share families of the independent-seats model (DESIGN §4.3, J2),
// LOWRANK_VERSION 1. Pure and deterministic: + - * / and Math.sqrt only, fixed start vectors, a fixed number of
// iterations, classical Gram-Schmidt done twice, Jacobi rotations on the small projected matrix.
//
//   S  the three-way share S(a|b,c) of owner class a, symmetrized in (b, c), weighted by sqrt(m_b m_c):
//      A_a = D sym(S_a) D ~ sum_h lam_{a,h} v_h v_h^T, the r eigenpairs largest in |lam| (ties: the larger lam, then
//      the lower index); u_{a,h}[b] = v_h[b] / sqrt(m_b).
//   Q  the pairwise share Q(a,b|c) of owner a against b with c's cards removed, not symmetric: the r largest singular
//      triples of D Q_a D; p_{a,h}[b] = left[b] / sqrt(m_b), q_{a,h}[c] = right[c] / sqrt(m_c).
// A class of marginal 0 has zero rows and columns and is left out (its factors are 0). The arrays are laid out for
// the kernel: U[(x * C + owner) * r + h], lam[owner * r + h] (and P, Qr, sig likewise).
import { LOWRANK_TERMS, LOWRANK_VERSION } from './versions.js';
import { internal, invalid } from './errors.js';

export const ITERATIONS = 24;
export const EXTRA = 8; // block size r + EXTRA (at most the number of classes that are dealt)
const JACOBI_SWEEPS = 60;
const ZERO_RATIO = 1e-24; // a vector whose squared norm falls below this fraction in Gram-Schmidt is replaced

/** The fixed start vector k over n coordinates. */
function startVector(k, n) {
  const v = new Float64Array(n);
  for (let i = 0; i < n; i += 1) v[i] = ((i * 7919 + k * 104729 + i * i * (k + 1)) % 1009) / 1009 - 0.5;
  return v;
}

/** x minus its projections on X[0..k-1], twice; returns the squared norm that is left. */
function residual(X, k, x, n) {
  for (let pass = 0; pass < 2; pass += 1) {
    for (let j = 0; j < k; j += 1) {
      const y = X[j];
      let d = 0;
      for (let i = 0; i < n; i += 1) d += x[i] * y[i];
      if (d !== 0) for (let i = 0; i < n; i += 1) x[i] -= d * y[i];
    }
  }
  let s = 0;
  for (let i = 0; i < n; i += 1) s += x[i] * x[i];
  return s;
}

/**
 * Classical Gram-Schmidt, twice, over the columns X[k] (each of length n, at most n columns). A vanishing column (a
 * start vector that depends on the earlier ones, or a direction the matrix sends to 0) is replaced by the canonical
 * vector e_j farthest from the earlier columns (the largest 1 - sum_i X[i][j]^2, ties the lowest j), so the block
 * keeps its full width: a direction lost once is otherwise never found again.
 */
function orthonormalize(X, n) {
  for (let k = 0; k < X.length; k += 1) {
    const x = X[k];
    let before = 0;
    for (let i = 0; i < n; i += 1) before += x[i] * x[i];
    let s = residual(X, k, x, n);
    if (!(s > ZERO_RATIO * before) || s === 0) {
      let best = 0;
      let left = -Infinity;
      for (let j = 0; j < n; j += 1) {
        let t = 1;
        for (let i = 0; i < k; i += 1) t -= X[i][j] * X[i][j];
        if (t > left) {
          left = t;
          best = j;
        }
      }
      x.fill(0);
      x[best] = 1;
      s = residual(X, k, x, n);
    }
    const f = 1 / Math.sqrt(s);
    for (let i = 0; i < n; i += 1) x[i] *= f;
  }
}

/** Symmetric eigen-decomposition of a p x p matrix by cyclic Jacobi rotations: { values, vectors (column k) }. */
export function jacobiEigen(M, p) {
  const A = Float64Array.from(M);
  const V = new Float64Array(p * p);
  for (let i = 0; i < p; i += 1) V[i * p + i] = 1;
  let total = 0;
  for (let i = 0; i < p * p; i += 1) total += A[i] * A[i];
  for (let sweep = 0; sweep < JACOBI_SWEEPS; sweep += 1) {
    let off = 0;
    for (let i = 0; i < p; i += 1) for (let j = i + 1; j < p; j += 1) off += A[i * p + j] * A[i * p + j];
    if (!(off > 1e-32 * total)) break;
    for (let a = 0; a < p; a += 1) {
      for (let b = a + 1; b < p; b += 1) {
        const apq = A[a * p + b];
        if (apq === 0) continue;
        const theta = (A[b * p + b] - A[a * p + a]) / (2 * apq);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < p; k += 1) {
          const x = A[k * p + a];
          const y = A[k * p + b];
          A[k * p + a] = c * x - s * y;
          A[k * p + b] = s * x + c * y;
        }
        for (let k = 0; k < p; k += 1) {
          const x = A[a * p + k];
          const y = A[b * p + k];
          A[a * p + k] = c * x - s * y;
          A[b * p + k] = s * x + c * y;
        }
        for (let k = 0; k < p; k += 1) {
          const x = V[k * p + a];
          const y = V[k * p + b];
          V[k * p + a] = c * x - s * y;
          V[k * p + b] = s * x + c * y;
        }
      }
    }
  }
  const values = Array.from({ length: p }, (_, i) => A[i * p + i]);
  return { values, vectors: V };
}

/** Indices 0..p-1 ordered by |value| descending, then value descending, then index. */
function orderByMagnitude(values) {
  return values.map((_, i) => i).sort((i, j) => {
    const d = Math.abs(values[j]) - Math.abs(values[i]);
    if (d !== 0) return d;
    if (values[j] !== values[i]) return values[j] - values[i];
    return i - j;
  });
}

/** The buffers of the blocked products for p vectors of length n, made once per decomposition of one matrix. */
function workspace(n, p) {
  return { M: new Float64Array(n * p), out: new Float64Array(n * p), acc: new Float64Array(p) };
}

/** The p vectors X as the columns of the n x p matrix ws.M (row-major). */
function columnsInto(X, n, M) {
  const p = X.length;
  for (let k = 0; k < p; k += 1) {
    const x = X[k];
    for (let j = 0; j < n; j += 1) M[j * p + k] = x[j];
  }
}

/** The rows of the n x p matrix M into the p vectors Y (each of length n). */
function vectorsInto(M, n, Y) {
  const p = Y.length;
  for (let j = 0; j < n; j += 1) {
    const o = j * p;
    for (let k = 0; k < p; k += 1) Y[k][j] = M[o + k];
  }
}

/**
 * A times every vector of X into the vectors Y (A n x n, row-major), all vectors in one sweep of A. Y may be X: X is
 * copied into the workspace before Y is written. Each entry is summed over j in ascending order with one running sum,
 * as the dot product of one vector would be: the bytes do not depend on the blocking.
 */
function mulEach(A, X, n, ws, Y) {
  const p = X.length;
  const Xm = ws.M;
  const { out, acc } = ws;
  columnsInto(X, n, Xm);
  for (let i = 0; i < n; i += 1) {
    acc.fill(0);
    const io = i * n;
    for (let j = 0; j < n; j += 1) {
      const a = A[io + j];
      const jo = j * p;
      for (let k = 0; k < p; k += 1) acc[k] += a * Xm[jo + k];
    }
    out.set(acc, i * p);
  }
  vectorsInto(out, n, Y);
}

/**
 * A transposed times every vector of X into the vectors Y (which may be X, as for mulEach), all vectors in one sweep
 * of A, each entry summed over i in ascending order from 0 (a zero entry of a vector adds a zero, which leaves the sum
 * as skipping it would).
 */
function mulEachT(A, X, n, ws, Y) {
  const p = X.length;
  const Xm = ws.M;
  const { out } = ws;
  columnsInto(X, n, Xm);
  out.fill(0);
  for (let i = 0; i < n; i += 1) {
    const io = i * n;
    const xo = i * p;
    for (let j = 0; j < n; j += 1) {
      const a = A[io + j];
      const jo = j * p;
      for (let k = 0; k < p; k += 1) out[jo + k] += a * Xm[xo + k];
    }
  }
  vectorsInto(out, n, Y);
}

const block = (p, n) => Array.from({ length: p }, () => new Float64Array(n));

/**
 * Top-r eigenpairs (by |lambda|) of the symmetric n x n matrix A: { lambdas[r], vectors: r Float64Array(n) }.
 * Exported for the unit test of planted spectra (B8).
 */
export function topEigen(A, n, r) {
  const p = Math.min(n, r + EXTRA);
  const ws = workspace(n, p);
  const X = Array.from({ length: p }, (_, k) => startVector(k, n));
  orthonormalize(X, n);
  for (let it = 0; it < ITERATIONS; it += 1) {
    mulEach(A, X, n, ws, X);
    orthonormalize(X, n);
  }
  const AX = block(p, n);
  mulEach(A, X, n, ws, AX);
  const H = new Float64Array(p * p);
  for (let i = 0; i < p; i += 1) {
    for (let j = i; j < p; j += 1) {
      let s = 0;
      for (let k = 0; k < n; k += 1) s += X[i][k] * AX[j][k];
      let t = 0;
      for (let k = 0; k < n; k += 1) t += X[j][k] * AX[i][k];
      const v = 0.5 * (s + t);
      H[i * p + j] = v;
      H[j * p + i] = v;
    }
  }
  const { values, vectors } = jacobiEigen(H, p);
  const order = orderByMagnitude(values).slice(0, Math.min(r, p));
  const lambdas = new Float64Array(r);
  const out = Array.from({ length: r }, () => new Float64Array(n));
  order.forEach((col, h) => {
    lambdas[h] = values[col];
    const v = out[h];
    for (let k = 0; k < p; k += 1) {
      const w = vectors[k * p + col];
      if (w === 0) continue;
      const x = X[k];
      for (let i = 0; i < n; i += 1) v[i] += w * x[i];
    }
  });
  return { lambdas, vectors: out };
}

/** Top-r singular triples of the n x n matrix A (not symmetric): { sigmas[r], left: r vectors, right: r vectors }. */
export function topSingular(A, n, r) {
  const p = Math.min(n, r + EXTRA);
  const ws = workspace(n, p);
  const y = new Float64Array(n);
  const mulAt = (x) => {
    y.fill(0);
    for (let i = 0; i < n; i += 1) {
      const xi = x[i];
      if (xi === 0) continue;
      const io = i * n;
      for (let j = 0; j < n; j += 1) y[j] += A[io + j] * xi;
    }
    return y;
  };
  const X = Array.from({ length: p }, (_, k) => startVector(k, n));
  const Z = block(p, n);
  orthonormalize(X, n);
  for (let it = 0; it < ITERATIONS; it += 1) {
    mulEachT(A, X, n, ws, Z);
    mulEach(A, Z, n, ws, X);
    orthonormalize(X, n);
  }
  mulEachT(A, X, n, ws, Z);
  const Y = Z; // A^T x_k
  const H = new Float64Array(p * p);
  for (let i = 0; i < p; i += 1) {
    for (let j = i; j < p; j += 1) {
      let s = 0;
      for (let k = 0; k < n; k += 1) s += Y[i][k] * Y[j][k];
      H[i * p + j] = s;
      H[j * p + i] = s;
    }
  }
  const { values, vectors } = jacobiEigen(H, p);
  const order = orderByMagnitude(values).slice(0, Math.min(r, p));
  const sigmas = new Float64Array(r);
  const left = Array.from({ length: r }, () => new Float64Array(n));
  const right = Array.from({ length: r }, () => new Float64Array(n));
  order.forEach((col, h) => {
    const s2 = values[col] > 0 ? values[col] : 0;
    const sigma = Math.sqrt(s2);
    const l = left[h];
    for (let k = 0; k < p; k += 1) {
      const w = vectors[k * p + col];
      if (w === 0) continue;
      const x = X[k];
      for (let i = 0; i < n; i += 1) l[i] += w * x[i];
    }
    if (!(sigma > 0)) {
      l.fill(0);
      return;
    }
    sigmas[h] = sigma;
    const rv = mulAt(l);
    for (let i = 0; i < n; i += 1) right[h][i] = rv[i] / sigma;
  });
  return { sigmas, left, right };
}

/**
 * The decomposition of an independent model's families. `families`: { S: bool, Q: bool }; `rank` defaults to
 * LOWRANK_TERMS (tests may change it; it goes into the spec hash). `owners` [from, to) restricts the owner classes
 * computed (a thread may compute a range; the caller joins the ranges with joinFactors, the bytes are the same).
 */
export function decompose(model, {
  rank = LOWRANK_TERMS, families = { S: true, Q: true }, owners = null, shared = false,
} = {}) {
  if (model.kind !== 'independent') throw internal('only the independent-seats model is decomposed');
  if (model.S === null) throw internal('the model has no three-way table');
  if (!Number.isInteger(rank) || rank < 1 || rank > model.classes) throw invalid(`the decomposition rank is 1 to ${model.classes}`);
  const C = model.classes;
  const r = rank;
  const [from, to] = owners === null ? [0, C] : owners;
  const active = [];
  for (let c = 0; c < C; c += 1) if (model.m[c] > 0) active.push(c);
  const n = active.length;
  const root = active.map((c) => Math.sqrt(model.m[c]));
  const alloc = shared ? (length) => new Float64Array(new SharedArrayBuffer(length * 8)) : (length) => new Float64Array(length);
  const U = families.S ? alloc(C * C * r) : null;
  const lam = families.S ? alloc(C * r) : null;
  const P = families.Q ? alloc(C * C * r) : null;
  const Qr = families.Q ? alloc(C * C * r) : null;
  const sig = families.Q ? alloc(C * r) : null;
  const A = new Float64Array(n * n);
  for (let a = from; a < to; a += 1) {
    if (!(model.m[a] > 0)) continue;
    if (families.S) {
      for (let i = 0; i < n; i += 1) {
        for (let j = 0; j < n; j += 1) {
          const b = active[i];
          const c = active[j];
          A[i * n + j] = 0.5 * (model.S[(a * C + b) * C + c] + model.S[(a * C + c) * C + b]) * root[i] * root[j];
        }
      }
      const { lambdas, vectors } = topEigen(A, n, Math.min(r, n));
      for (let h = 0; h < Math.min(r, n); h += 1) {
        lam[a * r + h] = lambdas[h];
        for (let i = 0; i < n; i += 1) U[(active[i] * C + a) * r + h] = vectors[h][i] / root[i];
      }
    }
    if (families.Q) {
      for (let i = 0; i < n; i += 1) {
        for (let j = 0; j < n; j += 1) A[i * n + j] = model.Q[(a * C + active[i]) * C + active[j]] * root[i] * root[j];
      }
      const { sigmas, left, right } = topSingular(A, n, Math.min(r, n));
      for (let h = 0; h < Math.min(r, n); h += 1) {
        sig[a * r + h] = sigmas[h];
        for (let i = 0; i < n; i += 1) {
          P[(active[i] * C + a) * r + h] = left[h][i] / root[i];
          Qr[(active[i] * C + a) * r + h] = right[h][i] / root[i];
        }
      }
    }
  }
  return {
    version: LOWRANK_VERSION, r, classes: C, owners: [from, to], U, lam, P, Qr, sig,
  };
}

// a computed vector's weighted squared norm is one but for the rounding of its orthonormalization
const NORM_SLACK = 1e-9;

/**
 * What a range of factors computed apart (the owners [from, to) of `model`'s decomposition) has that `decompose` never
 * makes, or null: the thread runner's check of a worker's answer (DESIGN §4.9, B11). Structural only: owners outside
 * the range, owners of marginal 0, rows of classes of marginal 0 and terms past the number of dealt classes are exact
 * zeros; every S vector of a computed owner has weighted (by m) squared norm one, whatever its eigenvalue (the block is
 * completed); a Q pair is two such vectors when its singular value is positive and zeros when it is 0, and an owner
 * whose Q block has a number other than 0 has a positive first singular value.
 */
export function factorRangeProblem(model, factors, [from, to]) {
  const C = model.classes;
  const { r } = factors;
  let n = 0;
  for (let c = 0; c < C; c += 1) if (model.m[c] > 0) n += 1;
  const k = Math.min(r, n);
  const live = (a) => a >= from && a < to && model.m[a] > 0;
  for (const name of ['lam', 'sig']) {
    const x = factors[name];
    if (x === null) continue;
    for (let a = 0; a < C; a += 1) {
      for (let h = 0; h < r; h += 1) {
        const v = x[a * r + h];
        if ((!live(a) || h >= k) && v !== 0) return `${name} of owner ${a}, term ${h}, which is not computed`;
        if (name === 'sig' && !(v >= 0)) return `a negative singular value of owner ${a}`;
      }
    }
  }
  for (const name of ['U', 'P', 'Qr']) {
    const x = factors[name];
    if (x === null) continue;
    for (let a = 0; a < C; a += 1) {
      for (let h = 0; h < r; h += 1) {
        const computed = live(a) && h < k;
        let norm = 0;
        for (let b = 0; b < C; b += 1) {
          const v = x[(b * C + a) * r + h];
          if (!computed || !(model.m[b] > 0)) {
            if (v !== 0) return `${name} of owner ${a}, term ${h}, class ${b}, which is not computed`;
            continue;
          }
          norm += model.m[b] * v * v;
        }
        if (!computed) continue;
        const unit = name === 'U' || factors.sig[a * r + h] > 0;
        if (unit ? !(Math.abs(norm - 1) <= NORM_SLACK) : norm !== 0) return `${name} of owner ${a}, term ${h}, is not ${unit ? 'a unit vector' : 'zero'}`;
      }
    }
  }
  if (factors.sig !== null) {
    for (let a = from; a < to; a += 1) {
      if (!live(a) || factors.sig[a * r] > 0) continue;
      for (let b = 0; b < C; b += 1) {
        if (!(model.m[b] > 0)) continue;
        for (let c = 0; c < C; c += 1) {
          if (model.m[c] > 0 && model.Q[(a * C + b) * C + c] !== 0) return `owner ${a} has a Q block but no singular value`;
        }
      }
    }
  }
  return null;
}

/**
 * Join owner ranges computed apart (each covers its owners, zeros elsewhere) into one decomposition, on shared memory
 * when `shared`. Every part must have the first part's rank, classes and families, with arrays of their full lengths.
 */
export function joinFactors(parts, { shared = false } = {}) {
  if (parts.length === 0) throw internal('no factors to join');
  const { r, classes: C } = parts[0];
  const alloc = shared ? (length) => new Float64Array(new SharedArrayBuffer(length * 8)) : (length) => new Float64Array(length);
  const lengths = {
    U: C * C * r, lam: C * r, P: C * C * r, Qr: C * C * r, sig: C * r,
  };
  for (const part of parts) {
    if (part.version !== LOWRANK_VERSION || part.r !== r || part.classes !== C) throw internal('factor ranges of other decompositions');
    for (const [name, length] of Object.entries(lengths)) {
      const x = part[name];
      if ((x === null) !== (parts[0][name] === null)) throw internal(`factor ranges with and without ${name}`);
      if (x !== null && !(x instanceof Float64Array && x.length === length)) throw internal(`${name} is not ${length} numbers`);
    }
  }
  const out = {
    version: LOWRANK_VERSION, r, classes: C, owners: [0, C],
    U: parts[0].U === null ? null : alloc(C * C * r),
    lam: parts[0].lam === null ? null : alloc(C * r),
    P: parts[0].P === null ? null : alloc(C * C * r),
    Qr: parts[0].Qr === null ? null : alloc(C * C * r),
    sig: parts[0].sig === null ? null : alloc(C * r),
  };
  const covered = new Uint8Array(C);
  for (const part of parts) {
    const [from, to] = part.owners;
    if (!(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from <= to && to <= C)) throw internal('a factor range out of the classes');
    for (let a = from; a < to; a += 1) {
      if (covered[a]) throw internal(`owner ${a} is in two factor ranges`);
      covered[a] = 1;
      for (const [name, wide] of [['U', true], ['P', true], ['Qr', true], ['lam', false], ['sig', false]]) {
        if (out[name] === null) continue;
        if (wide) for (let x = 0; x < C; x += 1) out[name].set(part[name].subarray((x * C + a) * r, (x * C + a + 1) * r), (x * C + a) * r);
        else out[name].set(part[name].subarray(a * r, (a + 1) * r), a * r);
      }
    }
  }
  if (covered.some((x) => x === 0)) throw internal('the factor ranges do not cover every owner');
  return out;
}
