// B8 of #498 PR-A (DESIGN §4.3, §4.10): the per-class decomposition of the three-way share families. With every term
// it is the exact solve; with 16 terms it is exact on a model whose families have rank 16; planted spectra come back
// in the fixed order with the Eckart-Young residual; degenerate inputs stay deterministic.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveSpec } from '../training/preflop-solver/spec.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { independentModel } from '../training/preflop-solver/model.js';
import {
  decompose, factorRangeProblem, joinFactors, topEigen, topSingular,
} from '../training/preflop-solver/lowrank.js';
import { independentModel as p2IndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { independentInput } from './helpers/preflop-sources.mjs';

const TOL = 1e-9;

const maxDiff = (a, b) => {
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
};

function xorshift(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 4294967296 - 0.5;
  };
}

/** n orthonormal vectors from a fixed seed. */
function orthonormal(n, seed) {
  const rand = xorshift(seed);
  const V = [];
  for (let k = 0; k < n; k += 1) {
    const v = Float64Array.from({ length: n }, rand);
    for (let pass = 0; pass < 2; pass += 1) {
      for (const w of V) {
        let d = 0;
        for (let i = 0; i < n; i += 1) d += v[i] * w[i];
        for (let i = 0; i < n; i += 1) v[i] -= d * w[i];
      }
    }
    let s = 0;
    for (let i = 0; i < n; i += 1) s += v[i] * v[i];
    for (let i = 0; i < n; i += 1) v[i] /= Math.sqrt(s);
    V.push(v);
  }
  return V;
}

/** sum_h a_h x_h y_h^T as an n x n row-major matrix. */
function outer(n, coefficients, X, Y) {
  const A = new Float64Array(n * n);
  coefficients.forEach((a, h) => {
    for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) A[i * n + j] += a * X[h][i] * Y[h][j];
  });
  return A;
}

const frobenius = (A, B) => {
  let s = 0;
  for (let i = 0; i < A.length; i += 1) s += (A[i] - B[i]) ** 2;
  return Math.sqrt(s);
};

const modelOf = (input) => independentModel(modelSnapshot(p2IndependentModel(input)));

/**
 * A 20-class model whose classes 16 to 19 deal exactly as classes 0 to 3: every family matrix of an owner has rank at
 * most 16 (the types), and a generic owner has rank 16.
 */
function rankSixteenModel() {
  const T = 16;
  const C = 20;
  const base = independentInput(T, 57);
  const type = (c) => (c < T ? c : c - T);
  const pair = new Float64Array(C * C * 3);
  const triple = new Float64Array(C ** 3 * 13);
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let o = 0; o < 3; o += 1) pair[(a * C + b) * 3 + o] = base.pair[(type(a) * T + type(b)) * 3 + o];
      for (let c = 0; c < C; c += 1) {
        const from = ((type(a) * T + type(b)) * T + type(c)) * 13;
        triple.set(base.triple.subarray(from, from + 13), ((a * C + b) * C + c) * 13);
      }
    }
  }
  return modelOf({
    classes: C, weight: Array.from({ length: C }, (_, c) => 1 + ((c * 5) % 7)), pair, triple,
  });
}

const specOf = (seats, maxIterations) => resolveSpec({
  schema: 1, seats, stacks: new Array(seats).fill(1500), ante: 100, eqr: 'none', maxIterations, gainTarget: 1e-12,
}).spec;

function solveBoth(seats, model, iterations, options) {
  const spec = specOf(seats, iterations);
  const { tables } = resolveSpec({
    schema: 1, seats, stacks: new Array(seats).fill(1500), ante: 100, eqr: 'none', maxIterations: iterations, gainTarget: 1e-12,
  });
  const run = (opts) => {
    const solver = createPreflopSolver(spec, tables, model, opts);
    solver.step(iterations);
    return solver.result();
  };
  return { exact: run({ exact: true }), factored: run(options) };
}

function assertSame(label, { exact, factored }) {
  assert.ok(maxDiff(exact.strategy, factored.strategy) <= TOL, `${label}: strategy ${maxDiff(exact.strategy, factored.strategy)}`);
  assert.ok(maxDiff(exact.gains, factored.gains) <= TOL, `${label}: gains ${maxDiff(exact.gains, factored.gains)}`);
  assert.ok(maxDiff(exact.ev, factored.ev) <= TOL, `${label}: EV ${maxDiff(exact.ev, factored.ev)}`);
}

test('B8: with every term (r = C) the factored solve is the exact solve, also with a class of marginal 0', () => {
  const model = modelOf(independentInput(5, 41));
  for (const seats of [4, 6]) assertSame(`${seats} seats`, solveBoth(seats, model, 50, { rank: 5 }));
  const zero = modelOf(independentInput(5, 43, { marginal: [2, 0, 1, 3, 1] }));
  const factors = decompose(zero, { rank: 5 });
  for (let h = 0; h < 5; h += 1) {
    assert.equal(factors.lam[1 * 5 + h], 0, 'no factor is owned by the class of marginal 0');
    assert.equal(factors.sig[1 * 5 + h], 0);
    for (let x = 0; x < 5; x += 1) assert.equal(factors.U[(1 * 5 + x) * 5 + h], 0, 'and it is in no factor');
  }
  assertSame('4 seats, a class of marginal 0', solveBoth(4, zero, 50, { rank: 5 }));
});

test('B8: sixteen terms solve exactly a 20-class model whose family matrices have rank 16 at most, one exactly 16', () => {
  const model = rankSixteenModel();
  const factors = decompose(model, { rank: 16 });
  // an owner of rank exactly 16: its sixteenth term is far from zero (dropping one term changes the answer)
  let exactly = false;
  for (let a = 0; a < 20; a += 1) {
    const top = Math.abs(factors.lam[a * 16]);
    if (Math.abs(factors.lam[a * 16 + 15]) > 1e-6 * top && factors.sig[a * 16 + 15] > 1e-6 * factors.sig[a * 16]) exactly = true;
  }
  assert.ok(exactly, 'an owner has sixteen terms of weight');
  // and with 18 terms the two extra are zero: the rank is at most 16 for every owner
  const wider = decompose(model, { rank: 18 });
  for (let a = 0; a < 20; a += 1) {
    for (const h of [16, 17]) {
      assert.ok(Math.abs(wider.lam[a * 18 + h]) <= 1e-9 * Math.abs(wider.lam[a * 18]), `owner ${a} term ${h} of S`);
      assert.ok(wider.sig[a * 18 + h] <= 1e-6 * wider.sig[a * 18], `owner ${a} term ${h} of Q`);
    }
  }
  assertSame('4 seats, 16 terms', solveBoth(4, model, 50, { rank: 16 }));
  assertSame('6 seats, 16 terms', solveBoth(6, model, 25, { rank: 16 }));
});

test('B8: a planted symmetric spectrum comes back in order (|lambda|, then lambda) with the Eckart-Young residual', () => {
  const n = 30;
  const V = orthonormal(n, 5);
  const planted = [10, -9.5, 9, -8, 7.5, 7, -6.5, 6, 5.5, -5, 4.5, 4, -3.5, 3, 2.5, -2,
    0.09, -0.08, 0.07, 0.06, -0.05, 0.04, 0.03, -0.02, 0.01, 0.009, -0.008, 0.007, 0.006, -0.005];
  const A = outer(n, planted, V, V);
  const { lambdas, vectors } = topEigen(A, n, 16);
  assert.ok(maxDiff(lambdas, planted.slice(0, 16)) <= 1e-9, `eigenvalues ${[...lambdas]}`);
  const residual = frobenius(A, outer(n, [...lambdas], vectors, vectors));
  const eckartYoung = Math.sqrt(planted.slice(16).reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(residual - eckartYoung) <= 1e-9, `residual ${residual} vs ${eckartYoung}`);
  // the same input gives the same bytes
  const again = topEigen(A, n, 16);
  assert.deepEqual(again.lambdas, lambdas);
  again.vectors.forEach((v, h) => assert.deepEqual(v, vectors[h]));
});

test('B8: equal eigenvalues (in exact arithmetic): the order is by magnitude, a tied group gives the same projection and bytes', () => {
  const n = 12;
  const V = orthonormal(n, 9);
  const planted = [9, -9, 5, 5, 5, 3, -2, 1, 0.5, 0.25, 0.125, 0.0625];
  const A = outer(n, planted, V, V);
  const { lambdas, vectors } = topEigen(A, n, 5);
  // the computed 9 and -9 differ in the last bits, so which comes first is the rounding's; the pair and the group are not
  const got = [...lambdas].map((x) => Math.round(x * 1e9) / 1e9);
  assert.deepEqual([...got.slice(0, 2)].sort((a, b) => a - b), [-9, 9]);
  assert.deepEqual(got.slice(2), [5, 5, 5]);
  for (let h = 1; h < 5; h += 1) assert.ok(Math.abs(lambdas[h]) <= Math.abs(lambdas[h - 1]), 'by magnitude');
  const projection = outer(n, [...lambdas], vectors, vectors);
  assert.ok(maxDiff(projection, outer(n, planted.slice(0, 5), V, V)) <= 1e-9);
  assert.deepEqual(topEigen(A, n, 5).lambdas, lambdas, 'the same bytes again');
});

test('B8: a planted spectrum of a matrix that is not symmetric: singular values in order, Eckart-Young residual', () => {
  const n = 24;
  const U = orthonormal(n, 11);
  const W = orthonormal(n, 13);
  const planted = Array.from({ length: n }, (_, h) => (h < 16 ? 20 - h : 0.05 / (h - 14)));
  const A = outer(n, planted, U, W);
  const { sigmas, left, right } = topSingular(A, n, 16);
  assert.ok(maxDiff(sigmas, planted.slice(0, 16)) <= 1e-9, `singular values ${[...sigmas]}`);
  const residual = frobenius(A, outer(n, [...sigmas], left, right));
  const eckartYoung = Math.sqrt(planted.slice(16).reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(residual - eckartYoung) <= 1e-9, `residual ${residual} vs ${eckartYoung}`);
});

test('B8: an S given unsymmetric is decomposed as its symmetric part; fewer classes than terms; same bytes; ranges join', () => {
  const C = 5;
  const rand = xorshift(17);
  const m = Float64Array.from([0.3, 0.1, 0.25, 0.2, 0.15]);
  const S = Float64Array.from({ length: C ** 3 }, () => 0.3 + rand() * 0.2);
  const Q = Float64Array.from({ length: C ** 3 }, () => 0.5 + rand() * 0.4);
  const fake = {
    kind: 'independent', classes: C, m, S, Q,
  };
  const factors = decompose(fake, { rank: C });
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      for (let c = 0; c < C; c += 1) {
        let s = 0;
        for (let h = 0; h < C; h += 1) s += factors.lam[a * C + h] * factors.U[(b * C + a) * C + h] * factors.U[(c * C + a) * C + h];
        const symmetric = 0.5 * (S[(a * C + b) * C + c] + S[(a * C + c) * C + b]);
        assert.ok(Math.abs(s - symmetric) <= 1e-9, `owner ${a}: (${b}, ${c}) gives ${s}, its symmetric part is ${symmetric}`);
        let q = 0;
        for (let h = 0; h < C; h += 1) q += factors.sig[a * C + h] * factors.P[(b * C + a) * C + h] * factors.Qr[(c * C + a) * C + h];
        assert.ok(Math.abs(q - Q[(a * C + b) * C + c]) <= 1e-9, `owner ${a}: Q(${b}, ${c})`);
      }
    }
  }
  assert.deepEqual(decompose(fake, { rank: C }), factors, 'the same input gives the same factors');
  const joined = joinFactors([decompose(fake, { rank: C, owners: [0, 2] }), decompose(fake, { rank: C, owners: [2, C] })]);
  for (const name of ['U', 'lam', 'P', 'Qr', 'sig']) assert.deepEqual(joined[name], factors[name], `${name} joined from owner ranges`);
  const ranges = () => [decompose(fake, { rank: C, owners: [0, 2] }), decompose(fake, { rank: C, owners: [2, C] })];
  const onShared = joinFactors(ranges(), { shared: true });
  for (const name of ['U', 'lam', 'P', 'Qr', 'sig']) {
    assert.ok(onShared[name].buffer instanceof SharedArrayBuffer, `${name} on shared memory`);
    assert.deepEqual(Float64Array.from(onShared[name]), factors[name]);
  }
  for (const [what, change, message] of [
    ['an owner twice', (parts) => [...parts, decompose(fake, { rank: C, owners: [1, 2] })], /in two factor ranges/],
    ['an owner missing', (parts) => [parts[0]], /do not cover/],
    ['another rank', (parts) => [parts[0], decompose(fake, { rank: C - 1, owners: [2, C] })], /other decompositions/],
    ['another version', (parts) => { parts[1].version += 1; return parts; }, /other decompositions/],
    ['another number of classes', (parts) => { parts[1].classes += 1; return parts; }, /other decompositions/],
    ['a family missing in one part', (parts) => { parts[1].P = null; return parts; }, /with and without P/],
    ['a short array', (parts) => { parts[1].sig = parts[1].sig.subarray(1); return parts; }, /sig is not/],
    ['a range out of the classes', (parts) => { parts[1].owners = [2, C + 1]; return parts; }, /out of the classes/],
    ['a range turned around', (parts) => { parts[1].owners = [C, 2]; return parts; }, /out of the classes/],
  ]) assert.throws(() => joinFactors(change(ranges())), message, what);
  assert.throws(() => joinFactors([]), /no factors/);
  assert.throws(() => decompose(fake, { rank: C + 1 }), /rank is 1 to 5/);
  // with fewer terms than classes the iteration itself sees the matrix: the unsymmetric S and its symmetric part give
  // the same factor bytes only if the decomposition symmetrizes before it iterates
  const C8 = 8;
  const m8 = Float64Array.from({ length: C8 }, (_, i) => (i + 1) / 36);
  const S8 = Float64Array.from({ length: C8 ** 3 }, () => rand() * 2 - 1);
  const symmetric8 = Float64Array.from(S8, (_, i) => {
    const a = Math.floor(i / C8 ** 2);
    const b = Math.floor(i / C8) % C8;
    const c = i % C8;
    return 0.5 * (S8[(a * C8 + b) * C8 + c] + S8[(a * C8 + c) * C8 + b]);
  });
  const Q8 = Float64Array.from({ length: C8 ** 3 }, () => rand());
  const given = decompose({ kind: 'independent', classes: C8, m: m8, S: S8, Q: Q8 }, { rank: 3, families: { S: true, Q: false } });
  const symmetrized = decompose({ kind: 'independent', classes: C8, m: m8, S: symmetric8, Q: Q8 }, { rank: 3, families: { S: true, Q: false } });
  assert.notDeepEqual(S8, symmetric8);
  assert.deepEqual(given.U, symmetrized.U, 'three terms of an unsymmetric S are the three terms of its symmetric part');
  assert.deepEqual(given.lam, symmetrized.lam);
});

test('B8: a block that spans every dealt class keeps every direction: identity matrices of 9 and 16 classes, a full-rank 16-class model', () => {
  for (const n of [9, 16]) {
    const I = new Float64Array(n * n);
    for (let i = 0; i < n; i += 1) I[i * n + i] = 1;
    const { lambdas } = topEigen(I, n, n);
    assert.deepEqual([...lambdas].map((x) => Math.round(x * 1e12) / 1e12), new Array(n).fill(1), `eigenvalues of the ${n} x ${n} identity`);
    const { sigmas } = topSingular(I, n, n);
    assert.deepEqual([...sigmas].map((x) => Math.round(x * 1e12) / 1e12), new Array(n).fill(1), `singular values of the ${n} x ${n} identity`);
    // a planted full spectrum with distinct magnitudes comes back whole
    const V = orthonormal(n, 400 + n);
    const planted = Array.from({ length: n }, (_, h) => (h % 2 === 0 ? 1 : -1) * (n - h) / n);
    const { lambdas: got } = topEigen(outer(n, planted, V, V), n, n);
    assert.ok(maxDiff(got, planted) <= TOL, `the planted spectrum of ${n} classes: ${maxDiff(got, planted)}`);
  }
  // every term of a 16-class model: the factored solve is the exact solve
  assertSame('16 classes, 16 terms', solveBoth(4, modelOf(independentInput(16, 41)), 3, { rank: 16 }));
  assertSame('9 classes, 9 terms', solveBoth(4, modelOf(independentInput(9, 43)), 3, { rank: 9 }));
  // classes of marginal 0 are left out: every term over the dealt classes is still exact
  for (const [C, zero] of [[9, [0, 4]], [16, [3, 9, 15]]]) {
    const marginal = Array.from({ length: C }, (_, c) => (zero.includes(c) ? 0 : 1 + (c % 3)));
    assertSame(`${C} classes, ${zero.length} not dealt, ${C} terms`, solveBoth(4, modelOf(independentInput(C, 47, { marginal })), 3, { rank: C }));
  }
});

test('B11: factorRangeProblem accepts what decompose makes, for any range, rank and classes of marginal 0, and names what it never makes', () => {
  const cases = [
    // [classes, marginal, rank]: every class dealt; four dealt of seven, rank 6 (terms past the four dealt are zeros)
    [6, null, 4], [7, [1, 0, 2, 0, 3, 1, 0], 6], [5, null, 5],
  ];
  for (const [C, marginal, rank] of cases) {
    const model = modelOf(independentInput(C, 47, marginal === null ? {} : { marginal }));
    const n = Array.from(model.m).filter((x) => x > 0).length;
    for (const owners of [[0, C], [0, 2], [2, C], [3, 3]]) {
      const f = decompose(model, { rank, owners });
      assert.equal(factorRangeProblem(model, f, owners), null, `C=${C} rank ${rank} owners ${owners}`);
    }
    const owners = [0, C];
    const r = rank;
    const k = Math.min(r, n);
    const live = Array.from({ length: C }, (_, c) => c).filter((c) => model.m[c] > 0);
    const dead = Array.from({ length: C }, (_, c) => c).filter((c) => !(model.m[c] > 0));
    const a = live[0];
    const forged = (edit) => {
      const f = decompose(model, { rank, owners });
      edit(f);
      return factorRangeProblem(model, f, owners);
    };
    const wide = (b, owner, h) => (b * C + owner) * r + h;
    assert.match(forged((f) => { f.sig[a * r] = -f.sig[a * r]; }), /negative singular value of owner/);
    assert.match(forged((f) => { f.U[wide(a, a, 0)] *= 1 + 1e-7; }), /U of owner \d+, term 0, is not a unit vector/);
    // a weighted norm: the same vector read without the weights is not one, and the check does not read it so
    assert.match(forged((f) => { for (const b of live) f.U[wide(b, a, 0)] = 1 / Math.sqrt(live.length); }), /is not a unit vector/);
    if (dead.length > 0) {
      assert.match(forged((f) => { f.U[wide(dead[0], a, 0)] = 1e-3; }), new RegExp(`U of owner ${a}, term 0, class ${dead[0]}, which is not computed`));
      assert.match(forged((f) => { f.lam[dead[0] * r] = 0.1; }), new RegExp(`lam of owner ${dead[0]}, term 0`));
    }
    if (k < r) {
      assert.match(forged((f) => { f.lam[a * r + k] = 0.1; }), new RegExp(`lam of owner ${a}, term ${k}, which is not computed`));
      assert.match(forged((f) => { f.P[wide(a, a, k)] = 0.1; }), new RegExp(`P of owner ${a}, term ${k}, class ${a}, which is not computed`));
    }
  }
});
