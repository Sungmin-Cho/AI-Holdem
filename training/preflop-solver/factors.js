// The factors a solve of the independent-seats model reads (lowrank.js, icm-prep.js), as bytes that can be kept and given to
// another solve (#614). They come from the model alone — not from the stacks, the ante, the prizes or the number of seats — so
// what one solve decomposed serves every later one of the same tables that reads the same families. Pure: who keeps the bytes, and
// where, is the caller's (tools/preflop-factors-cache.js).
import { canonicalJson, sha256Hex } from './identity.js';
import { decompose } from './lowrank.js';
import { decomposeIcm } from './icm-prep.js';
import { internal } from './errors.js';
import { LOWRANK_ICM_VERSION, LOWRANK_VERSION } from './versions.js';

// how many matrices (two factors, or one of a symmetric family) and value rows the five ordering families have (decomposeIcm)
const ORDER_MATRICES = 8;
const ORDER_VALUES = 5;

/**
 * What a solve decomposes, or null when it decomposes nothing (a joint model, the exact mode, no three-seat end):
 * { icm, S, Q, orders, rank, classes }. `families`: solver.js familiesOf's or icmFamiliesOf's.
 */
export function factorsWanted({ kind, icm, families, rank, classes, exact = false }) {
  const S = families.S === true;
  const Q = families.Q === true;
  const orders = families.orders === true;
  if (kind !== 'independent' || exact || !(S || Q || orders)) return null;
  return Object.freeze({ icm: icm === true, S, Q, orders, rank, classes });
}

/**
 * The key of the factors `want` names of the model of that identity (model.js: its tables' pins and MODEL_VERSION, which builds
 * it): the SHA-256 of all they depend on, the decomposition's versions included.
 */
export const factorsKey = (want, identity) => sha256Hex(canonicalJson({
  identity: { ...identity }, lowrank: LOWRANK_VERSION, lowrankIcm: want.icm ? LOWRANK_ICM_VERSION : null, ...want,
}));

// the arrays of `want`, in the order of the bytes: [kind, length], 'matrix' rows (x * C + owner) * r, 'values' owner * r
function layout({ S, Q, orders, rank: r, classes: C }) {
  const matrix = ['matrix', C * C * r];
  const values = ['values', C * r];
  return [...(S ? [matrix, values] : []), ...(Q ? [matrix, matrix, values] : []),
    ...(orders ? [...Array(ORDER_MATRICES).fill(matrix), ...Array(ORDER_VALUES).fill(values)] : [])];
}
const arraysOf = (F, { S, Q, orders }) => [...(S ? [F.U, F.lam] : []), ...(Q ? [F.P, F.Qr, F.sig] : []), ...(orders ? [...F.icm.mats, ...F.icm.vals] : [])];

/** How many bytes the factors `want` names are. */
export const factorsBytes = (want) => 8 * layout(want).reduce((sum, [, length]) => sum + length, 0);

/** The factors as bytes: their arrays, one after another, each number as this machine holds it. */
export function encodeFactors(F, want) {
  const out = new Uint8Array(factorsBytes(want));
  let at = 0;
  for (const x of arraysOf(F, want)) {
    out.set(new Uint8Array(x.buffer, x.byteOffset, x.byteLength), at);
    at += x.byteLength;
  }
  if (at !== out.length) throw internal('the factors have another size than their families');
  return out;
}

/** The decomposition `want` names, of every owner class or of those of `owners` alone. */
export const decomposed = (want, model, rows, { shared = false, owners = null } = {}) => (want.icm
  ? decomposeIcm(model, rows, { rank: want.rank, S: want.S, orders: want.orders, shared, owners })
  : decompose(model, { rank: want.rank, families: { S: want.S, Q: want.Q }, shared, owners }));

/**
 * The factors the bytes hold, as `decomposed` gives them, or null when they are not those of this model as this code decomposes
 * it: of another length, with a number that is not finite, or other than what is decomposed here for one owner class (a
 * hundredth of the work: bytes of another rule under a key that should have changed with it are seen by it, whichever class it is).
 */
export function decodeFactors(bytes, want, model, rows, { shared = false } = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== factorsBytes(want)) return null;
  const { rank: r, classes: C } = want;
  const plan = layout(want);
  let at = 0;
  const arrays = plan.map(([, length]) => {
    const x = shared ? new Float64Array(new SharedArrayBuffer(length * 8)) : new Float64Array(length);
    new Uint8Array(x.buffer).set(bytes.subarray(at, at + length * 8));
    at += length * 8;
    return x;
  });
  if (!arrays.every((x) => x.every(Number.isFinite))) return null;
  const owner = model.m.findIndex((mass) => mass > 0);
  const own = arraysOf(decomposed(want, model, rows, { owners: [owner, owner + 1] }), want);
  for (const [i, [kind]] of plan.entries()) {
    for (let x = 0; x < (kind === 'matrix' ? C : 1); x += 1) {
      for (let h = 0; h < r; h += 1) if (!Object.is(arrays[i][(x * C + owner) * r + h], own[i][(x * C + owner) * r + h])) return null;
    }
  }
  const next = arrays[Symbol.iterator]();
  const take = (there) => (there ? next.next().value : null);
  const [U, lam] = [take(want.S), take(want.S)];
  const [P, Qr, sig] = [take(want.Q), take(want.Q), take(want.Q)];
  const base = { version: !want.icm || want.S ? LOWRANK_VERSION : null, r, classes: C, owners: [0, C], U, lam, P, Qr, sig };
  if (!want.icm) return base;
  return { ...base, icm: want.orders ? Object.freeze({ version: LOWRANK_ICM_VERSION,
    mats: Object.freeze(Array.from({ length: ORDER_MATRICES }, () => take(true))), vals: Object.freeze(Array.from({ length: ORDER_VALUES }, () => take(true))) }) : null };
}
