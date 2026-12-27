// The hot loops of the solver kernel as a WebAssembly module that this file assembles itself, from the source below, when
// it is first needed (pure: no I/O, no clock, no randomness): no toolchain, and no binary in the repository. f64
// arithmetic, two hands or two terminals to a 128-bit operation, every expression in the order kernel.js writes it: the
// same bits. What differs changes no bit: a selection by a mask instead of a branch, a zero reach that is added (every
// reach is >= +0 and every sum starts at +0), and a hand with no twin reads a row of zeros.
//
// Standard SIMD and bulk memory only. No relaxed SIMD and no fused multiply-add, whose results may differ between
// machines: the instruction tables below do not have them. A 0/0 arises only in a lane the selection then drops, so no
// NaN is ever stored.
//
// The functions (kernel-heap.js lays out the memory they read and write, all addresses in bytes):
//   learn, split, average, add, best   2 to 8 actions each: a decision, over its hands
//   addTo, copy                        a vector added to another, bytes copied
//   showdown, fold                     2, 4 or 8 terminals at once, described by the frame (FRAME)
const I32 = 0x7f; const F64 = 0x7c; const V128 = 0x7b;
const flat = (x) => x.flat(Infinity);
function leb(value) { const out = []; let v = value >>> 0; do { const b = v & 0x7f; v >>>= 7; out.push(v ? b | 0x80 : b); } while (v); return out; }
function sleb(value) { const out = []; let v = value | 0; for (;;) { const b = v & 0x7f; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) { out.push(b); return out; } out.push(b | 0x80); } }
const f64bytes = (x) => [...new Uint8Array(new Float64Array([x]).buffer)];
const vec = (items) => [leb(items.length), items];
const simd = (op) => (...args) => [...args, 0xfd, leb(op)];
const mem = (op, align) => (at, offset = 0) => [at, 0xfd, leb(op), align, leb(offset)];
const i32 = { c: (v) => [0x41, sleb(v)], add: (a, b) => [a, b, 0x6a], sub: (a, b) => [a, b, 0x6b], mul: (a, b) => [a, b, 0x6c], shl: (a, k) => [a, [0x41, k], 0x74],
  lt: (a, b) => [a, b, 0x48], ge: (a, b) => [a, b, 0x4e], ltu: (a, b) => [a, b, 0x49], load: (at, o = 0) => [at, 0x28, 2, leb(o)], load8: (at, o = 0) => [at, 0x2d, 0, leb(o)], load16: (at, o = 0) => [at, 0x2f, 1, leb(o)] };
const f64 = { load: (at, o = 0) => [at, 0x2b, 3, leb(o)] };
const V = {
  load: mem(0x00, 3), store: (at, v, o = 0) => [at, v, 0xfd, 0x0b, 3, leb(o)], zero: [0xfd, 0x0c, new Array(16).fill(0)],
  c: (x) => [0xfd, 0x0c, f64bytes(x), f64bytes(x)], splat: simd(0x14), select: (a, b, mask) => [a, b, mask, 0xfd, 0x52],
  gt: simd(0x4a), add: simd(0xf0), sub: simd(0xf1), mul: simd(0xf2), div: simd(0xf3), max: simd(0xf5), pmax: simd(0xf7), promote: simd(0x5f), demote: simd(0x5e),
  load64: mem(0x5d, 3), load32: mem(0x5c, 2), lane64: (at, v, lane, o = 0) => [at, v, 0xfd, 0x57, 3, leb(o), lane],
};
// Two hands (w 2) or the odd last one (w 1): f32 cells and f64 vectors.
const loadCells = (w, at) => V.promote(w === 2 ? mem(0x5d, 2)(at) : V.load32(at));
const storeCells = (w, at, v) => [at, V.demote(v), 0xfd, w === 2 ? 0x5b : 0x5a, 2, 0, 0];
const loadVec = (w, at) => (w === 2 ? V.load(at) : V.load64(at));
const storeVec = (w, at, v) => (w === 2 ? V.store(at, v) : [at, v, 0xfd, 0x5b, 3, 0, 0]);

class Fn {
  constructor(name, params) { this.name = name; this.params = params; this.locals = []; this.names = new Map(); this.body = []; params.forEach(([id], k) => this.names.set(id, k)); }
  local(id, type) { if (!this.names.has(id)) { this.names.set(id, this.params.length + this.locals.length); this.locals.push(type); } return id; }
  get(id) { if (!this.names.has(id)) throw new Error(`local ${id}`); return [0x20, leb(this.names.get(id))]; }
  set(id, type, value) { this.local(id, type); return [value, 0x21, leb(this.names.get(id))]; }
  put(...code) { this.body.push(code); }
}
const loop = (body, again) => [0x03, 0x40, body, again, 0x0d, 0, 0x0b];
const when = (cond, body) => [cond, 0x04, 0x40, body, 0x0b];
const range = (K) => Array.from({ length: K }, (_, a) => a);

// for x (bytes of f32 cells) from 0 while two hands are left; then the odd one.
function perHand(f, n, body) {
  const x = f.local('x', I32);
  f.put(f.set('end2', I32, i32.shl([f.get(n), 0x41, sleb(-2), 0x71], 2)), f.set(x, I32, i32.c(0)));
  f.put(when(f.get('end2'), loop([body(2), f.set(x, I32, i32.add(f.get(x), i32.c(8)))], i32.ltu(f.get(x), f.get('end2')))));
  f.put(when([f.get(n), 0x41, 1, 0x71], body(1)));
}
const rows = (f, id, base, stride, K) => range(K).map((a) => f.set(`${id}${a}`, I32, a === 0 ? f.get(base) : i32.add(f.get(`${id}${a - 1}`), f.get(stride))));
const cellAt = (f, row) => i32.add(f.get(row), f.get('x'));
const vecAt = (f, row) => i32.add(f.get(row), i32.shl(f.get('x'), 1));
const sum = (f, ids, from = null) => ids.reduce((acc, id) => (acc === null ? f.get(id) : V.add(acc, f.get(id))), from);
// s_a: the strategy by regret matching, from the regrets r_a.
function matched(f, K) {
  return [range(K).map((a) => f.set(`p${a}`, V128, V.max(f.get(`r${a}`), V.zero))),
    f.set('pos', V128, sum(f, range(K).map((a) => `p${a}`))),
    f.set('mask', V128, V.gt(f.get('pos'), V.zero)),
    range(K).map((a) => f.set(`s${a}`, V128, V.select(V.div(f.get(`p${a}`), f.get('pos')), V.c(1 / K), f.get('mask'))))];
}
function learnK(K) {
  const f = new Fn(`learn${K}`, [['r', I32], ['n', I32], ['v', I32], ['stride', I32], ['out', I32], ['disc', F64]]);
  f.put(f.set('row', I32, i32.shl(f.get('n'), 2)), rows(f, 'R', 'r', 'row', K), rows(f, 'V', 'v', 'stride', K), f.set('D', V128, V.splat(f.get('disc'))));
  perHand(f, 'n', (w) => [
    range(K).map((a) => f.set(`r${a}`, V128, loadCells(w, cellAt(f, `R${a}`)))), matched(f, K),
    range(K).map((a) => f.set(`a${a}`, V128, loadVec(w, vecAt(f, `V${a}`)))),
    f.set('value', V128, range(K).reduce((acc, a) => V.add(acc, V.mul(f.get(`s${a}`), f.get(`a${a}`))), V.zero)),
    storeVec(w, vecAt(f, 'out'), f.get('value')),
    range(K).map((a) => storeCells(w, cellAt(f, `R${a}`), V.sub(V.add(V.mul(f.get(`r${a}`), V.select(f.get('D'), V.c(0.5), V.gt(f.get(`r${a}`), V.zero))), f.get(`a${a}`)), f.get('value')))),
  ]);
  return f;
}
function splitK(K) {
  const f = new Fn(`split${K}`, [['r', I32], ['s', I32], ['n', I32], ['opp', I32], ['t', I32], ['stride', I32], ['disc', F64]]);
  f.put(f.set('row', I32, i32.shl(f.get('n'), 2)), rows(f, 'R', 'r', 'row', K), rows(f, 'S', 's', 'row', K), rows(f, 'T', 't', 'stride', K), f.set('D', V128, V.splat(f.get('disc'))));
  perHand(f, 'n', (w) => [
    range(K).map((a) => f.set(`r${a}`, V128, loadCells(w, cellAt(f, `R${a}`)))), matched(f, K),
    f.set('reach', V128, loadVec(w, vecAt(f, 'opp'))),
    range(K).map((a) => [f.set(`w${a}`, V128, V.mul(f.get('reach'), f.get(`s${a}`))), storeVec(w, vecAt(f, `T${a}`), f.get(`w${a}`)),
      storeCells(w, cellAt(f, `S${a}`), V.add(V.mul(loadCells(w, cellAt(f, `S${a}`)), f.get('D')), f.get(`w${a}`)))]),
  ]);
  return f;
}
// The average strategy splits the reach; a hand that never reached the node its regret-matched one.
function averageK(K) {
  const f = new Fn(`average${K}`, [['r', I32], ['s', I32], ['n', I32], ['opp', I32], ['t', I32], ['stride', I32]]);
  f.put(f.set('row', I32, i32.shl(f.get('n'), 2)), rows(f, 'R', 'r', 'row', K), rows(f, 'S', 's', 'row', K), rows(f, 'T', 't', 'stride', K));
  perHand(f, 'n', (w) => [
    range(K).map((a) => f.set(`r${a}`, V128, loadCells(w, cellAt(f, `R${a}`)))), matched(f, K),
    range(K).map((a) => f.set(`w${a}`, V128, loadCells(w, cellAt(f, `S${a}`)))),
    f.set('total', V128, sum(f, range(K).map((a) => `w${a}`), V.zero)), f.set('mask', V128, V.gt(f.get('total'), V.zero)),
    f.set('reach', V128, loadVec(w, vecAt(f, 'opp'))),
    range(K).map((a) => storeVec(w, vecAt(f, `T${a}`), V.mul(f.get('reach'), V.select(V.div(f.get(`w${a}`), f.get('total')), f.get(`s${a}`), f.get('mask'))))),
  ]);
  return f;
}
function foldRowsK(name, K, start, step) {
  const f = new Fn(`${name}${K}`, [['v', I32], ['stride', I32], ['n', I32], ['out', I32]]);
  f.put(rows(f, 'V', 'v', 'stride', K));
  perHand(f, 'n', (w) => storeVec(w, vecAt(f, 'out'), range(K).reduce((acc, a) => step(acc, loadVec(w, vecAt(f, `V${a}`))), start)));
  return f;
}
function addTo() {
  const f = new Fn('addTo', [['out', I32], ['v', I32], ['n', I32]]);
  perHand(f, 'n', (w) => storeVec(w, vecAt(f, 'out'), V.add(loadVec(w, vecAt(f, 'out')), loadVec(w, vecAt(f, 'v')))));
  return f;
}
function copy() {
  const f = new Fn('copy', [['to', I32], ['from', I32], ['bytes', I32]]);
  f.put(f.get('to'), f.get('from'), f.get('bytes'), 0xfc, 0x0a, 0, 0);
  return f;
}
// ------------------------------------------------------------ terminals, 2G at a time (G vectors)
/** Where the frame, the one argument of a terminal function, holds what: Int32 pointers and counts, then a pointer to the
 * reach and one to the values of each lane, then the lanes' amounts (Float64). `bytes` is its size. */
export const FRAME = Object.freeze({ order: 0, below: 4, above: 8, c1M: 12, c2M: 16, oO: 20, c1O: 24, c2O: 28, first: 32, n: 36, m: 40, laneR: 44, laneF: 48, laneCs: 52, twin: 56, reach: 64, out: 96, amount: 128, bytes: 192 });
function frame(f, names) { return names.map((id) => f.set(id, I32, i32.load(f.get('at'), FRAME[id]))); }
const lanesIn = (f, G) => range(2 * G).map((k) => [f.set(`q${k}`, I32, i32.load(f.get('at'), FRAME.reach + 4 * k)), f.set(`o${k}`, I32, i32.load(f.get('at'), FRAME.out + 4 * k))]);
const amounts = (f, G) => range(G).map((g) => f.set(`A${g}`, V128, V.load(f.get('at'), FRAME.amount + 16 * g)));
const SH = { 1: 4, 2: 5, 4: 6 }; // bytes of a row of 2G lanes, as a shift
const clearCs = (f, G) => [f.get('laneCs'), i32.c(0), i32.c(52 * 16 * G), 0xfc, 0x0b, 0];
const gather = (f, G, idx) => range(G).map((g) => V.store(f.get('b'), V.lane64(i32.add(f.get(`q${2 * g + 1}`), idx), V.load64(i32.add(f.get(`q${2 * g}`), idx)), 1), 16 * g));
const zeroSums = (f, G) => range(G).map((g) => f.set(`t${g}`, V128, V.zero));
// the reach row at b joins the sums: total, then its two cards
const join = (f, G) => [range(G).map((g) => [f.set(`x${g}`, V128, V.load(f.get('b'), 16 * g)), f.set(`t${g}`, V128, V.add(f.get(`t${g}`), f.get(`x${g}`)))]),
  ['ca', 'cb'].map((c) => range(G).map((g) => V.store(f.get(c), V.add(V.load(f.get(c), 16 * g), f.get(`x${g}`)), 16 * g)))];
const cards = (f, G, a, b, j) => [f.set('ca', I32, i32.add(f.get('laneCs'), i32.shl(i32.load8(i32.add(f.get(a), j)), SH[G]))), f.set('cb', I32, i32.add(f.get('laneCs'), i32.shl(i32.load8(i32.add(f.get(b), j)), SH[G])))];
const clear = (f, g) => V.sub(V.sub(f.get(`t${g}`), V.load(f.get('ca'), 16 * g)), V.load(f.get('cb'), 16 * g));
const scatter = (f, G, idx, value) => range(G).map((g) => [f.set('y', V128, value(g)), [i32.add(f.get(`o${2 * g}`), idx), f.get('y'), 0xfd, 0x5b, 3, 0, 0], [i32.add(f.get(`o${2 * g + 1}`), idx), f.get('y'), 0xfd, 0x5b, 3, 0, 1]]);
const step = (f, id, by) => f.set(id, I32, i32.add(f.get(id), i32.c(by)));

function showdownG(G) {
  const f = new Fn(`showdown${2 * G}`, [['at', I32]]);
  const row = 16 * G;
  for (const id of ['j', 'k', 'b', 'e', 'ca', 'cb', 'i']) f.local(id, I32);
  f.put(frame(f, ['order', 'below', 'above', 'c1M', 'c2M', 'oO', 'c1O', 'c2O', 'first', 'n', 'm', 'laneR', 'laneF', 'laneCs']), lanesIn(f, G), amounts(f, G));
  const rowOf = (base, idx) => i32.add(f.get(base), i32.shl(idx, SH[G]));
  f.put(f.set('j', I32, f.get('first')), f.set('b', I32, rowOf('laneR', f.get('j'))));
  f.put(when(i32.lt(f.get('j'), f.get('m')), loop([f.set('i', I32, i32.shl(i32.load(i32.add(f.get('oO'), i32.shl(f.get('j'), 2))), 3)), gather(f, G, f.get('i')), step(f, 'b', row), step(f, 'j', 1)], i32.lt(f.get('j'), f.get('m')))));
  // the hands each hand beats
  f.put(clearCs(f, G), zeroSums(f, G), f.set('j', I32, f.get('first')), f.set('b', I32, rowOf('laneR', f.get('j'))), f.set('k', I32, i32.c(0)), f.set('e', I32, f.get('laneF')));
  f.put(loop([
    f.set('i', I32, i32.load16(i32.add(f.get('below'), i32.shl(f.get('k'), 1)))),
    when(i32.lt(f.get('j'), f.get('i')), loop([cards(f, G, 'c1O', 'c2O', f.get('j')), join(f, G), step(f, 'b', row), step(f, 'j', 1)], i32.lt(f.get('j'), f.get('i')))),
    cards(f, G, 'c1M', 'c2M', f.get('k')),
    range(G).map((g) => V.store(f.get('e'), V.mul(f.get(`A${g}`), clear(f, g)), 16 * g)),
    step(f, 'e', row), step(f, 'k', 1)], i32.lt(f.get('k'), f.get('n'))));
  // those it loses to
  f.put(clearCs(f, G), zeroSums(f, G), f.set('j', I32, i32.sub(f.get('m'), i32.c(1))), f.set('b', I32, rowOf('laneR', f.get('j'))), f.set('k', I32, i32.sub(f.get('n'), i32.c(1))), f.set('e', I32, rowOf('laneF', f.get('k'))));
  f.put(loop([
    f.set('i', I32, i32.load16(i32.add(f.get('above'), i32.shl(f.get('k'), 1)))),
    when(i32.ge(f.get('j'), f.get('i')), loop([cards(f, G, 'c1O', 'c2O', f.get('j')), join(f, G), step(f, 'b', -row), step(f, 'j', -1)], i32.ge(f.get('j'), f.get('i')))),
    cards(f, G, 'c1M', 'c2M', f.get('k')), f.set('i', I32, i32.shl(i32.load(i32.add(f.get('order'), i32.shl(f.get('k'), 2))), 3)),
    scatter(f, G, f.get('i'), (g) => V.sub(V.load(f.get('e'), 16 * g), V.mul(f.get(`A${g}`), clear(f, g)))),
    step(f, 'e', -row), step(f, 'k', -1)], i32.ge(f.get('k'), i32.c(0))));
  return f;
}
// Hands in range order (c1O, c2O the opponent's cards, c1M, c2M this player's); twin: the opponent's row with the same two
// cards, or a row of zeros.
function foldG(G) {
  const f = new Fn(`fold${2 * G}`, [['at', I32]]);
  const row = 16 * G;
  for (const id of ['j', 'b', 'ca', 'cb', 'i']) f.local(id, I32);
  f.put(frame(f, ['c1M', 'c2M', 'c1O', 'c2O', 'n', 'm', 'laneR', 'laneCs', 'twin']), lanesIn(f, G), amounts(f, G));
  f.put(clearCs(f, G), zeroSums(f, G), f.set('j', I32, i32.c(0)), f.set('b', I32, f.get('laneR')));
  f.put(loop([f.set('i', I32, i32.shl(f.get('j'), 3)), gather(f, G, f.get('i')), cards(f, G, 'c1O', 'c2O', f.get('j')), join(f, G), step(f, 'b', row), step(f, 'j', 1)], i32.lt(f.get('j'), f.get('m'))));
  f.put(f.set('j', I32, i32.c(0)));
  f.put(loop([cards(f, G, 'c1M', 'c2M', f.get('j')), f.set('b', I32, i32.add(f.get('laneR'), i32.shl(i32.load(i32.add(f.get('twin'), i32.shl(f.get('j'), 2))), SH[G]))),
    scatter(f, G, i32.shl(f.get('j'), 3), (g) => V.mul(V.add(clear(f, g), V.load(f.get('b'), 16 * g)), f.get(`A${g}`))), step(f, 'j', 1)], i32.lt(f.get('j'), f.get('n'))));
  return f;
}

/** The most actions of a decision the module has functions for. */
export const MOST_ACTIONS = 8;
/** The module, assembled from the source above: the same bytes every time. */
export function hotBytes() {
  const Ks = range(MOST_ACTIONS - 1).map((k) => k + 2);
  const fns = [...Ks.map(learnK), ...Ks.map(splitK), ...Ks.map(averageK), ...Ks.map((K) => foldRowsK('add', K, V.zero, V.add)), ...Ks.map((K) => foldRowsK('best', K, V.c(-Infinity), V.pmax)),
    addTo(), copy(), ...[1, 2, 4].map(showdownG), ...[1, 2, 4].map(foldG)];
  const section = (id, body) => { const b = flat(body); return [id, leb(b.length), b]; };
  const name = (text) => vec([...text].map((c) => c.charCodeAt(0)));
  const code = fns.map((f) => { const b = flat([leb(f.locals.length), f.locals.map((type) => [1, type]), f.body, 0x0b]); return [leb(b.length), b]; });
  return Uint8Array.from(flat([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    section(1, vec(fns.map((f) => [0x60, vec(f.params.map(([, type]) => type)), 0]))),
    section(2, vec([[name('m'), name('memory'), 2, 1, 1, leb(65536)]])),
    section(3, vec(fns.map((_, k) => leb(k)))),
    section(7, vec(fns.map((f, k) => [name(f.name), 0, leb(k)]))),
    section(10, vec(code))]));
}

let compiled = null;
/**
 * The compiled module: { module, reason }. `reason` says why there is none: 'no-webassembly' or 'not-compiled'. A module is
 * kept for the next call, a failure is not.
 */
export function hotModule() {
  if (compiled) return { module: compiled, reason: null };
  const { WebAssembly: wasm } = globalThis;
  if (typeof wasm !== 'object' || wasm === null) return { module: null, reason: 'no-webassembly' };
  try {
    const bytes = hotBytes();
    if (wasm.validate(bytes)) compiled = new wasm.Module(bytes);
  } catch { /* not compiled */ }
  return compiled ? { module: compiled, reason: null } : { module: null, reason: 'not-compiled' };
}
/** Forgets the compiled module, so that the next call compiles again (tests). */
export function forgetHotModule() { compiled = null; }

/** The functions of the module over `memory`, by the number of actions or of lanes. */
export function hotOn(module, memory) {
  const { exports } = new globalThis.WebAssembly.Instance(module, { m: { memory } });
  const family = (id) => range(MOST_ACTIONS + 1).map((K) => (K < 2 ? null : exports[`${id}${K}`]));
  const lanes = (id) => ({ 2: exports[`${id}2`], 4: exports[`${id}4`], 8: exports[`${id}8`] });
  return { learn: family('learn'), split: family('split'), average: family('average'), add: family('add'), best: family('best'),
    addTo: exports.addTo, copy: exports.copy, showdown: lanes('showdown'), fold: lanes('fold') };
}
