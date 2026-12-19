// A test whose answer is only meaningful when an outside condition held (its premise: a helper process let go in time,
// a game was still being played while it was read) runs again when the premise did not hold — and only then.
//
// `attempt(run)` does one complete run, with everything it needs created afresh, and says
//   { ok, premise, detail }
// `ok` — the run gave the answer the test wants (the caller asserts it). `premise` — the outside condition held, whatever the answer was.
// `detail` — what to say about the run if it is reported (what was seen, with the times that decide the premise).
//
// A run whose premise held ends the wait whatever its answer: the caller judges that answer, and a wrong one is the
// product's — it is never retried away. A run whose premise did not hold is run again even if its answer was the wanted
// one (that answer was not given under the condition the test is about), up to `tries` runs in all; then the test fails
// with the detail of every run. A run that throws is a failure at once (the harness broke), not a premise that did not hold.
export async function untilPremiseHolds(attempt, { tries = 3, what } = {}) {
  if (!Number.isInteger(tries) || tries < 1) throw new TypeError('tries must be a positive integer');
  const unmet = [];
  for (let run = 1; run <= tries; run += 1) {
    const result = await attempt(run);
    if (result.premise) return { ...result, run, unmet };
    unmet.push(`run ${run}: ${result.detail}`);
  }
  throw new Error(`${what ?? 'the test'}: the premise did not hold in ${tries} runs (it is not skipped); ${unmet.join('; ')}`);
}
