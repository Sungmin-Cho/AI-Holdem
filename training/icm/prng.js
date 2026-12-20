// The random stream of the ICM estimators (#472): xoshiro128** seeded through splitmix32, and an exponential variate
// that needs no Math.log / Math.exp / Math.pow. Those three are the places where two Node versions may round one ulp
// apart, and a seeded estimate must be the same bytes on the Node 20, 22 and 26 that run the suite; + - * / and
// comparisons are correctly rounded in IEEE 754 everywhere, so a stream built from them alone is the same stream.
// Pure, no imports.

const LN2 = 0.6931471805599453;
const SQRT2 = 1.4142135623730951;
const bitsView = new DataView(new ArrayBuffer(8));

/**
 * Natural logarithm of a positive finite number from + - * / only: the exponent and mantissa are split through the
 * bit pattern, the mantissa m in [1/sqrt 2, sqrt 2) goes through 2 atanh((m - 1) / (m + 1)), a series whose argument
 * is at most 0.1716 so twelve odd terms are exact to well below 1e-16.
 */
export function lnPlain(x) {
  if (!(x > 0) || x === Infinity) throw new RangeError('lnPlain needs a positive finite number');
  bitsView.setFloat64(0, x, false);
  let high = bitsView.getUint32(0, false);
  let exponent = ((high >>> 20) & 0x7ff) - 1023;
  if (exponent === -1023) { // a subnormal: lift it into the normal range first
    return lnPlain(x * 18014398509481984) - 54 * LN2; // 2^54
  }
  high = (high & 0x800fffff) | (1023 << 20);
  bitsView.setUint32(0, high, false);
  let m = bitsView.getFloat64(0, false);
  if (m > SQRT2) { m /= 2; exponent += 1; }
  const f = (m - 1) / (m + 1);
  const f2 = f * f;
  let series = 1 / 23;
  for (let k = 21; k >= 1; k -= 2) series = series * f2 + 1 / k;
  return exponent * LN2 + 2 * f * series;
}

function splitmix32(state) {
  let z = (state.value + 0x9e3779b9) | 0;
  state.value = z;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  return (z ^ (z >>> 16)) >>> 0;
}

/** A stream of one seed (an integer in [0, 2^32)): `unit()` in [0, 1), `exp()` Exp(1), `below(k)` in [0, k). */
export function createRng(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('the seed is a whole number from 0 to 2^32 - 1');
  const seeding = { value: seed | 0 };
  return makeRng(splitmix32(seeding) | 0, splitmix32(seeding) | 0, splitmix32(seeding) | 0, splitmix32(seeding) | 0);
}

/**
 * The same generator with its whole 128-bit state given as four 32-bit words (a SHA-256 digest cut in four): streams
 * keyed by long tuples cannot collide the way 32-bit seeds do. An all-zero state (not a valid xoshiro state) becomes the
 * state whose first word is 1.
 */
export function createRngFromWords(words) {
  if (!Array.isArray(words) || words.length !== 4) throw new RangeError('the state is four 32-bit words');
  for (let i = 0; i < 4; i += 1) {
    if (!Number.isInteger(words[i]) || words[i] < 0 || words[i] > 0xffffffff) throw new RangeError('the state is four 32-bit words');
  }
  return makeRng(words[0] | 0, words[1] | 0, words[2] | 0, words[3] | 0);
}

function makeRng(first, second, third, fourth) {
  let s0 = first;
  let s1 = second;
  let s2 = third;
  let s3 = fourth;
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1;
  const rotl = (x, k) => (x << k) | (x >>> (32 - k));
  const word = () => {
    const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);
    return result;
  };
  // 53 random bits as an integer in [0, 2^53): 27 from one word, then 26 from the next, in that order.
  const bits53 = () => (word() >>> 5) * 67108864 + (word() >>> 6);
  const unit = () => bits53() / 9007199254740992;
  return {
    word,
    unit,
    /** An Exp(1) variate: -ln(w) with w = (k + 1) / 2^53 for the 53-bit integer k, so w is exact, in (0, 1], and P(w) is uniform. */
    exp: () => -lnPlain((bits53() + 1) / 9007199254740992),
    /** An integer in [0, k) without modulo bias (words at or above the largest multiple of k are dropped). */
    below(k) {
      if (!Number.isInteger(k) || k < 1 || k > 4294967296) throw new RangeError('below needs a whole number from 1 to 2^32');
      const limit = Math.floor(4294967296 / k) * k;
      let x = word();
      while (x >= limit) x = word();
      return x % k;
    },
  };
}
