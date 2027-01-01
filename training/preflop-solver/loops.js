// The two loops in which an ICM solve of the decomposed model spends its time (#583), in JavaScript and as WebAssembly SIMD that
// this file assembles itself when it is first needed (pure: no I/O, no clock, no randomness; no binary in the repository):
//
//   axpyRows   the projection of a reach row through a factor matrix (kernel.js projection): a sum of rows of the matrix
//   crossInto  the cross terms of a destination (kernel.js flushCross): for each class a, the sum over the support of Z . M[a]
//
// The two give the same bits. A projection is added number by number, so two at a time changes nothing; a cross sum is kept in
// two running sums, of the even and of the odd terms, which are the two lanes. Standard SIMD only: no relaxed SIMD and no fused
// multiply-add, whose results may differ between machines. So nothing a solve says depends on which of them ran, and no version is
// raised for it.
//
// The module reads and writes one memory (loopsRoom): the factors, which every thread of a solve reads, and a working area of its
// own for each thread. A solve that cannot have it, or a thread whose module does not give the JavaScript loops' bits (openLoops),
// runs the JavaScript ones on the same factors.
import { internal } from './errors.js';

/** y[yo + k] += f * sum over the classes s[i] of x[xo + s[i]] * M[mo + s[i] * len + k], for k < len; four rows to a pass over y. */
export function axpyRows(y, yo, len, M, mo, x, xo, s, ns, f) {
  let i = 0;
  for (; i + 3 < ns; i += 4) {
    const w0 = f * x[xo + s[i]];
    const w1 = f * x[xo + s[i + 1]];
    const w2 = f * x[xo + s[i + 2]];
    const w3 = f * x[xo + s[i + 3]];
    const o0 = s[i] * len + mo;
    const o1 = s[i + 1] * len + mo;
    const o2 = s[i + 2] * len + mo;
    const o3 = s[i + 3] * len + mo;
    for (let k = 0; k < len; k += 1) y[yo + k] += (w0 * M[o0 + k] + w1 * M[o1 + k]) + (w2 * M[o2 + k] + w3 * M[o3 + k]);
  }
  for (; i < ns; i += 1) {
    const w = f * x[xo + s[i]];
    const o = s[i] * len + mo;
    for (let k = 0; k < len; k += 1) y[yo + k] += w * M[o + k];
  }
}

/**
 * y[yo + a] += mu[a] * (the sum over the `ns` classes b of `s` and h < r of Z[b * r + h] * M[(a * C + b) * r + h]), for every class
 * a with mu[a] not 0. Each sum is made in two running sums (even and odd h); two rows at a time share the loads of Z (a row's sum
 * is the same alone or paired).
 */
export function crossInto(y, yo, mu, M, Z, s, ns, C, r) {
  const CR = C * r;
  for (let a = 0; a < C; a += 1) {
    if (mu[a] === 0) continue;
    let a2 = a + 1;
    while (a2 < C && mu[a2] === 0) a2 += 1;
    const ao = a * CR;
    let e0 = 0;
    let o0 = 0;
    if (a2 < C) {
      const ao2 = a2 * CR;
      let e1 = 0;
      let o1 = 0;
      for (let j = 0; j < ns; j += 1) {
        const bo = s[j] * r;
        const m0 = ao + bo;
        const m1 = ao2 + bo;
        let h = 0;
        for (; h + 1 < r; h += 2) {
          const z0 = Z[bo + h];
          const z1 = Z[bo + h + 1];
          e0 += z0 * M[m0 + h];
          o0 += z1 * M[m0 + h + 1];
          e1 += z0 * M[m1 + h];
          o1 += z1 * M[m1 + h + 1];
        }
        if (h < r) {
          e0 += Z[bo + h] * M[m0 + h];
          e1 += Z[bo + h] * M[m1 + h];
        }
      }
      y[yo + a2] += mu[a2] * (e1 + o1);
    } else {
      for (let j = 0; j < ns; j += 1) {
        const bo = s[j] * r;
        const m0 = ao + bo;
        let h = 0;
        for (; h + 1 < r; h += 2) {
          e0 += Z[bo + h] * M[m0 + h];
          o0 += Z[bo + h + 1] * M[m0 + h + 1];
        }
        if (h < r) e0 += Z[bo + h] * M[m0 + h];
      }
    }
    y[yo + a] += mu[a] * (e0 + o0);
    a = a2;
  }
}

// ------------------------------------------------------------ the module
/** The terms per class the module is made for: the product's (LOWRANK_TERMS). A solve of another number runs in JavaScript. */
export const LOOPS_TERMS = 16;
const I32 = 0x7f;
const V128 = 0x7b;
const range = (k) => Array.from({ length: k }, (_, i) => i);
function leb(value) { const out = []; let v = value; do { const b = v & 0x7f; v >>>= 7; out.push(v ? b | 0x80 : b); } while (v); return out; }
// (a constant is signed: one whose last seven bits would read as negative takes one byte more)
const whole = (v) => { const out = leb(v); if (out.at(-1) & 0x40) out.push(out.pop() | 0x80, 0); return [0x41, out]; };
const vec = (items) => [leb(items.length), items];
const simd = (code) => (...args) => [...args, 0xfd, leb(code)];
const [splat, add, mul] = [0x14, 0xf0, 0xf2].map(simd); // f64x2
const ZERO = [0xfd, 0x0c, new Array(16).fill(0)];
const load = (at, offset = 0) => [at, 0xfd, 0x00, 3, leb(offset)]; // v128.load
const store = (at, value, offset = 0) => [at, value, 0xfd, 0x0b, 3, leb(offset)]; // v128.store
const number = (at, offset = 0) => [at, 0x2b, 3, leb(offset)]; // f64.load
const address = (at) => [at, 0x28, 2, 0]; // i32.load
const plus = (a, b) => [a, b, 0x6a];
const below = (a, b) => [a, b, 0x49]; // i32.lt_u
const repeat = (body, go) => [0x03, 0x40, body, go, 0x0d, 0, 0x0b]; // body, again while `go`

/** A function of the addresses and byte counts `params` (i32); a local is named and typed where it is first set. */
function fn(name, params, make) {
  const ids = new Map(params.map((id, k) => [id, k]));
  const types = [];
  const get = (id) => [0x20, leb(ids.get(id))];
  const set = (id, type, value) => {
    if (!ids.has(id)) { ids.set(id, params.length + types.length); types.push(type); }
    return [value, 0x21, leb(ids.get(id))];
  };
  const body = make(get, set);
  return { name, params: params.length, code: [vec(types.map((type) => [1, type])), body, 0x0b] };
}

// y += the sum of K rows m0.. of `bytes` bytes, each times its weight (K numbers at w): axpyRows's pass over y. Eight numbers a turn.
const axpy = (K) => fn(`axpy${K}`, ['y', 'w', 'bytes', ...range(K).map((k) => `m${k}`)], (get, set) => {
  const term = (k, at) => mul(get(`w${k}`), load(get(`m${k}`), at));
  const sum = (at) => (K === 4 ? add(add(term(0, at), term(1, at)), add(term(2, at), term(3, at))) : term(0, at));
  return [
    range(K).map((k) => set(`w${k}`, V128, splat(number(get('w'), 8 * k)))),
    set('end', I32, plus(get('y'), get('bytes'))),
    repeat([
      range(4).map((u) => store(get('y'), add(load(get('y'), 16 * u), sum(16 * u)), 16 * u)),
      ['y', ...range(K).map((k) => `m${k}`)].map((id) => set(id, I32, plus(get(id), whole(64)))),
    ], below(get('y'), get('end'))),
  ];
});

// K rows of a matrix, `row` bytes apart from m on: their two running sums over the classes from s to end (the offsets of their
// rows of LOOPS_TERMS numbers, one at least) of z times the row, written to out, a pair to a row: crossInto's inner loops.
const cross = (K) => fn(`cross${K}`, ['out', 'z', 's', 'end', 'row', 'm'], (get, set) => [
  range(K).map((k) => [set(`e${k}`, V128, ZERO), set(`r${k}`, I32, k === 0 ? get('m') : plus(get(`r${k - 1}`), get('row')))]),
  repeat([
    set('b', I32, address(get('s'))),
    set('zb', I32, plus(get('z'), get('b'))),
    range(K).map((k) => set(`p${k}`, I32, plus(get(`r${k}`), get('b')))),
    range(LOOPS_TERMS / 2).map((u) => [set('v', V128, load(get('zb'), 16 * u)), range(K).map((k) => set(`e${k}`, V128, add(get(`e${k}`), mul(get('v'), load(get(`p${k}`), 16 * u)))))]),
    set('s', I32, plus(get('s'), whole(4))),
  ], below(get('s'), get('end'))),
  range(K).map((k) => store(get('out'), get(`e${k}`), 16 * k)),
]);

const PAGE = 65536;
/** The module, assembled from the functions above: the same bytes every time. It takes a shared memory, `m.memory`. */
export function loopsBytes() {
  const fns = [axpy(4), axpy(1), cross(4), cross(1)];
  const section = (id, body) => { const bytes = body.flat(Infinity); return [id, leb(bytes.length), bytes]; };
  const name = (text) => vec([...text].map((c) => c.charCodeAt(0)));
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    section(1, vec(fns.map((f) => [0x60, vec(new Array(f.params).fill(I32)), 0]))),
    section(2, vec([[name('m'), name('memory'), 2, 3, 1, leb(65536)]])),
    section(3, vec(fns.map((_, k) => leb(k)))),
    section(7, vec(fns.map((f, k) => [name(f.name), 0, leb(k)]))),
    section(10, vec(fns.map((f) => { const code = f.code.flat(Infinity); return [leb(code.length), code]; }))),
  ].flat(Infinity));
}

// ------------------------------------------------------------ the memory
// A working area: a projection, the cross terms, four weights, the running sums of each class, the support's offsets.
const areaParts = (C) => [8 * C * LOOPS_TERMS, 8 * C * LOOPS_TERMS, 8 * 4, 16 * C, 4 * C];
const areaBytes = (C) => 16 * Math.ceil(areaParts(C).reduce((sum, x) => sum + x, 0) / 16);
const roomPages = (bytes, areas, C) => Math.ceil((bytes + areas * areaBytes(C)) / PAGE);
/** The bytes of the memory of a solve: its factors' `bytes`, `areas` working areas of C classes, and what fills the last page. */
export const roomBytes = (bytes, areas, C) => PAGE * roomPages(bytes, areas, C);

/**
 * The memory of a solve's loops, or null when there is none to have: { take, area }. `take()` gives the function that hands
 * out the factors' arrays (Float64Array of a length, zeros, one after another), from the start again each time it is called;
 * `area(k)`: what the k-th thread opens its loops with (openLoops). The memory lives as long as an array or an area of it does.
 */
export function loopsRoom({ bytes, areas, classes }) {
  const pages = roomPages(bytes, areas, classes);
  let memory;
  try { memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }); } catch { return null; }
  let used = false;
  return {
    take() {
      if (used) new Uint8Array(memory.buffer, 0, bytes).fill(0);
      used = true;
      let at = 0;
      return (length) => {
        const start = at;
        at += 8 * length;
        if (at > bytes) throw internal('the factors are larger than their room');
        return new Float64Array(memory.buffer, start, length);
      };
    },
    area(k) {
      if (!(k < areas)) throw internal('a thread more than the room has areas for');
      return { memory, at: bytes + k * areaBytes(classes) };
    },
  };
}

// ------------------------------------------------------------ the loops of a thread
// (The factors are whole rows of sixteen numbers of eight bytes, so the address of a number here is a multiple of eight; that of an
// offset of the support, a multiple of four.)
function loopsOn({ memory, at }, C) {
  const run = new WebAssembly.Instance(new WebAssembly.Module(loopsBytes()), { m: { memory } }).exports;
  const CR = C * LOOPS_TERMS;
  const row = 8 * CR;
  const starts = areaParts(C).reduce((list, size) => [...list, list.at(-1) + size], [at]);
  const [yAt, zAt, wAt, eAt, sAt] = starts;
  const [y0, z0, w0, e0] = [[yAt, CR], [zAt, CR], [wAt, 4], [eAt, 2 * C]].map(([start, length]) => new Float64Array(memory.buffer, start, length));
  const s0 = new Int32Array(memory.buffer, sAt, C);
  return {
    /** `y` (C * LOOPS_TERMS numbers) = the projection through M of the reach x[xo + c] over the `ns` classes of `s`. */
    project(y, M, x, xo, s, ns) {
      const m = M.byteOffset;
      y0.fill(0);
      let i = 0;
      for (; i + 3 < ns; i += 4) {
        for (let k = 0; k < 4; k += 1) w0[k] = x[xo + s[i + k]];
        run.axpy4(yAt, wAt, row, m + s[i] * row, m + s[i + 1] * row, m + s[i + 2] * row, m + s[i + 3] * row);
      }
      for (; i < ns; i += 1) {
        w0[0] = x[xo + s[i]];
        run.axpy1(yAt, wAt, row, m + s[i] * row);
      }
      y.set(y0);
    },
    /** crossInto, of LOOPS_TERMS terms. */
    crossInto(y, yo, mu, M, Z, s, ns) {
      if (ns === 0) e0.fill(0);
      else {
        const m = M.byteOffset;
        const end = sAt + 4 * ns;
        z0.set(Z);
        for (let j = 0; j < ns; j += 1) s0[j] = 8 * LOOPS_TERMS * s[j];
        let a = 0;
        for (; a + 3 < C; a += 4) run.cross4(eAt + 16 * a, zAt, sAt, end, row, m + a * row);
        for (; a < C; a += 1) run.cross1(eAt + 16 * a, zAt, sAt, end, row, m + a * row);
      }
      for (let a = 0; a < C; a += 1) if (mu[a] !== 0) y[yo + a] += mu[a] * (e0[2 * a] + e0[2 * a + 1]);
    },
  };
}

// How many classes the supports of the check have: every number of rows left over of four, and all of them.
const CHECKED = Object.freeze([0, 1, 2, 3, 4, 5, 7, 8, 64, Infinity]);
/**
 * Whether the loops give the JavaScript ones' bits: each size of CHECKED, going round the matrices a solve reads. It finds a machine that
 * runs the module wrongly. That the module is the right one is not asked here, in the memory the factors are in: its bytes come from
 * this file alone, and the test pins them.
 */
function agrees(loops, C, matrices) {
  const CR = C * LOOPS_TERMS;
  const number = (i) => (((i * 37) % 101) - 50) / 97; // of both signs, and 0
  const x = Float64Array.from({ length: C }, (_, c) => number(c));
  const mu = Float64Array.from({ length: C }, (_, c) => Math.abs(number(c + 7)));
  const Z = Float64Array.from({ length: CR }, (_, i) => number(i + 3));
  const same = (a, b) => a.every((v, i) => Object.is(v, b[i]));
  return range(Math.max(CHECKED.length, matrices.length)).every((k) => {
    const M = matrices[k % matrices.length];
    const ns = Math.min(C, CHECKED[k % CHECKED.length]);
    const s = Int32Array.from({ length: ns }, (_, i) => Math.floor((i * C) / ns)); // spread over the classes, in their order
    const [here, there] = [new Float64Array(CR), new Float64Array(CR)];
    axpyRows(here, 0, CR, M, 0, x, 0, s, ns, 1);
    loops.project(there, M, x, 0, s, ns);
    if (!same(here, there)) return false;
    const [into, onto] = [Float64Array.from(mu), Float64Array.from(mu)];
    crossInto(into, 0, mu, M, Z, s, ns, C, LOOPS_TERMS);
    loops.crossInto(onto, 0, mu, M, Z, s, ns);
    return same(into, onto);
  });
}

/**
 * The loops of one thread over the factor matrices `matrices` of its solve's room, in its own `area`; or null, and the thread runs
 * the JavaScript ones: there is no WebAssembly here or no SIMD in it, or what it gives is not what they give. `make`: what makes the
 * loops that are looked at (the tests give faulty ones).
 */
export function openLoops(area, { classes, matrices, make = loopsOn }) {
  try {
    const loops = make(area, classes);
    return agrees(loops, classes, matrices) ? loops : null;
  } catch { return null; }
}
