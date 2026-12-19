// A test whose answer is only meaningful when an outside condition held (its premise: a helper process let go in time,
// a game was still being played while it was read) runs again when the premise did not hold — and only then.
//
// `attempt(run)` does one complete run, with everything it needs created afresh, and says
//   { ok, premise, detail }
// `ok` — the run gave the answer the test wants. `premise` — the outside condition held, whatever the answer was.
// `detail` — what to say about the run if it is reported (what was seen, with the times that decide the premise).
//
// A run that is `ok` ends the wait, and so does a run whose premise held although its answer is not the wanted one: that
// answer is the product's, and the caller fails the test on it at once — it is never retried away. Only a run whose
// premise did not hold is run again, up to `tries` runs in all; then the test fails with the detail of every run. A run
// that throws is a failure at once (the harness broke), not a premise that did not hold.
export async function untilPremiseHolds(attempt, { tries = 3, what } = {}) {
  if (!Number.isInteger(tries) || tries < 1) throw new TypeError('tries must be a positive integer');
  const unmet = [];
  for (let run = 1; run <= tries; run += 1) {
    const result = await attempt(run);
    if (result.ok || result.premise) return { ...result, run, unmet };
    unmet.push(`run ${run}: ${result.detail}`);
  }
  throw new Error(`${what ?? 'the test'}: the premise did not hold in ${tries} runs (it is not skipped); ${unmet.join('; ')}`);
}
