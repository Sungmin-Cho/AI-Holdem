// The ordering rows of the three-seat table as an ICM solve of four seats or more prepares with them (#581), pure: of every cell
// (a, b, c) of the hand classes the 13 weak orderings' weights and the row's scale, the numbers of P2's model (pf-model.js
// buildIndependentModel and its snapshot) to the bit, made once and not twice.
//
// They are some 290 MB that nothing reads once a solve is prepared (but the exact mode of tests and oracles, which keeps them). Memory an
// array lets go of can stay the process's even after a full collection (macOS's allocator keeps the empty block, and gives it back late
// or not at all), so these arrays are on resizable buffers: giveBack() shrinks them to nothing, and the system has the memory at once,
// whenever the next collection is. Every reader goes through the one OrderingRows, whose arrays are null from then on: a read that comes too late throws,
// where a shrunk array would give undefined.
import { ORDERINGS } from '../pushfold/allin-format.js';
import { invalid } from './errors.js';

const resizable = (Type, length) => new Type(new ArrayBuffer(length * Type.BYTES_PER_ELEMENT, { maxByteLength: length * Type.BYTES_PER_ELEMENT }), 0, length);

/** The rows of `classes` classes: `probs` (13 to a cell) and `scale`, until they are given back. */
export class OrderingRows {
  constructor(classes) {
    this.probs = resizable(Float32Array, classes ** 3 * ORDERINGS);
    this.scale = resizable(Float64Array, classes ** 3);
  }

  /** Gives the memory back. Nothing may read the rows afterwards: their arrays are gone. */
  giveBack() {
    const buffers = [this.probs, this.scale].map((array) => array?.buffer);
    this.probs = null;
    this.scale = null;
    for (const buffer of buffers) buffer?.resize(0);
  }
}

/**
 * The rows of `table` (what openAllin3 returned: lookup(a, b, c) gives { possible, prob }). A row is its orderings over the largest of
 * them, rounded to Float32, and its scale 1 over their sum, added in Float64; a cell that cannot be dealt, or with no ordering above
 * 0, is a chop. P2 divides once more by the largest entry, which is 1 by then.
 */
export function tableRows(table, classes) {
  const rows = new OrderingRows(classes);
  const { probs, scale } = rows;
  let cell = 0;
  for (let a = 0; a < classes; a += 1) {
    for (let b = 0; b < classes; b += 1) {
      for (let c = 0; c < classes; c += 1, cell += 1) {
        const { possible, prob } = table.lookup(a, b, c);
        const from = cell * ORDERINGS;
        let top = 0;
        if (possible) for (let o = 0; o < ORDERINGS; o += 1) if (prob[o] > top) top = prob[o];
        if (!(top > 0)) { probs[from] = 1; scale[cell] = 1; continue; }
        let total = 0;
        for (let o = 0; o < ORDERINGS; o += 1) {
          const weight = Math.fround(prob[o] / top);
          if (!(weight >= 0)) throw invalid(`the cell ${cell} of the three-seat table has the entry ${prob[o]}`);
          probs[from + o] = weight;
          total += weight;
        }
        scale[cell] = 1 / total;
      }
    }
  }
  return rows;
}
