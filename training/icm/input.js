// The one way this folder reads a list the caller owns (#472 PR-A): the length once, checked, then each entry once by
// index; a read that throws is a refusal, never an uncoded exception. What is checked is what is computed with. A
// thrown value is never inspected (it may be a revoked proxy): the reads sit alone in their `try`. Pure; no imports.

/**
 * A plain copy of `value`, an array of `min` to `max` entries. `invalid(message)` builds the error to throw. With a
 * `cache` (a Map from caller list to the one copy read) a list reachable through two properties is read once; the copy
 * is checked against the bounds of each use.
 */
export function readList(value, min, max, message, invalid, cache) {
  let copy = null;
  let unreadable = false;
  try {
    if (cache !== undefined && cache.has(value)) {
      copy = cache.get(value);
    } else if (Array.isArray(value)) {
      const length = value.length;
      // a length outside the bounds is refused before anything is read or allocated
      if (Number.isSafeInteger(length) && length >= min && length <= max) {
        copy = [];
        for (let i = 0; i < length; i += 1) copy.push(value[i]);
        if (cache !== undefined) cache.set(value, copy);
      }
    }
  } catch {
    unreadable = true;
  }
  if (unreadable) throw invalid('a list that cannot be read');
  if (copy === null || !(copy.length >= min && copy.length <= max)) throw invalid(message);
  return copy.slice();
}
