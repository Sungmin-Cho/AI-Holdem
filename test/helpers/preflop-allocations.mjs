// Counting the memory a piece of code allocates, apart from the estimator (#498 PR-A, DESIGN §4.9, B11). While `run`
// runs, every typed array constructor and both buffer constructors are subclasses that count what they allocate: a
// typed array made from a length, an array or another typed array counts its new buffer; one made on a buffer counts
// nothing (the buffer's constructor counted it, if it was made during the run). Arrays made by `slice`, `map` and the
// like on arrays from before the run are counted too (each kind's species is the counting subclass meanwhile).
// Nothing is freed while `run` runs in the code this is used on (each step keeps what it makes until it returns), so
// the sum is the bytes alive at its end.
const KINDS = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'BigInt64Array', 'BigUint64Array'];
const BUFFERS = ['ArrayBuffer', 'SharedArrayBuffer'];

/** { value, bytes }: what `run()` returns and the bytes of the buffers made while it ran. */
export function allocationsOf(run) {
  const originals = new Map();
  let bytes = 0;
  const isBuffer = (x) => x instanceof originals.get('ArrayBuffer') || x instanceof originals.get('SharedArrayBuffer');
  for (const name of BUFFERS) {
    const Original = globalThis[name];
    originals.set(name, Original);
    const Counted = class extends Original {
      constructor(...args) {
        super(...args);
        bytes += this.byteLength;
      }

      static [Symbol.hasInstance](x) { return x instanceof Original; }
    };
    Object.defineProperty(Counted, 'name', { value: name });
    globalThis[name] = Counted;
  }
  for (const name of KINDS) {
    const Original = globalThis[name];
    originals.set(name, Original);
    const Counted = class extends Original {
      constructor(...args) {
        super(...args);
        if (!isBuffer(args[0])) bytes += this.byteLength;
      }

      // an array made before the count is still an instance of its kind
      static [Symbol.hasInstance](x) { return x instanceof Original; }
    };
    Object.defineProperty(Counted, 'name', { value: name });
    Object.defineProperty(Original, Symbol.species, { configurable: true, get: () => Counted });
    globalThis[name] = Counted;
  }
  try {
    const value = run();
    return { value, bytes };
  } finally {
    for (const [name, Original] of originals) {
      if (KINDS.includes(name)) delete Original[Symbol.species];
      globalThis[name] = Original;
    }
  }
}
