// The lobby journey's engine-fault pieces that run without a browser, so that
// test/lobby-engine-fault.test.js exercises the very code the journey runs (#383).
import fs from "node:fs";
import path from "node:path";
import { runExclusive, writeJsonAtomic } from "../../engine/state.js";
import { formatActionNotice } from "../../server/public/action-controller.js";

// The host's own decision is open on the table. The action bar is shown only for it, and fold is
// enabled only while no action of the host is pending (server/public/app.js paintActionBar). The
// markup ships #btn-fold enabled and #action-status with text, and the hidden bar leaves both as
// they are, so neither of them alone says whose turn it is (#367).
export const HOST_TURN_OPEN = "(()=>{const d=document.querySelector('#table')?.contentDocument;const bar=d?.querySelector('#action-bar'),fold=d?.querySelector('#btn-fold');return Boolean(bar&&!bar.hidden&&fold&&!fold.disabled);})()";

/**
 * Damage the engine state of a session (seats: null) under the engine's own mutex
 * (engine/state.js runExclusive), so no engine step can be between its read and its write of
 * state.json while the damage goes in: a step that holds the mutex saves first, and the damage
 * lands on top of what it saved (#367, #383). `beforeWrite(bytes)` runs inside the mutex with the
 * bytes about to be replaced, before anything is written; `mutex` is passed to runExclusive as its
 * options. Returns the replaced bytes.
 */
export function damageEngineState(sessionDir, { beforeWrite = () => {}, mutex } = {}) {
  const engineFile = path.join(sessionDir, "state.json");
  return runExclusive(sessionDir, () => {
    const before = fs.readFileSync(engineFile);
    beforeWrite(before);
    writeJsonAtomic(engineFile, { ...JSON.parse(before), seats: null });
    return before;
  }, mutex);
}

// The notices the table shows for a request answered STALE_DECISION or DECISION_CLOSED: the
// controller then stays idle on the view it has, whose decision the relay has closed. Other
// notices (a cancellation or a rejection on a decision that is still open) leave it open.
export const CLOSED_DECISION_NOTICES = ["STALE_DECISION", "DECISION_CLOSED"].map((code) => formatActionNotice({ code }));

/**
 * One poll of the table after resume, as a single browser evaluation (#367 r7):
 * - 'open' when the host's decision is open on a table that holds it from the relay: connected
 *   (#conn.on) and not showing a closed-decision notice. A retry answered STALE_DECISION (the
 *   resumed loop had already applied a fold whose response the table lost) leaves the old
 *   decision's buttons enabled until the new view arrives, with that notice shown; that is not an
 *   open decision (#383 path 3). It is reported as 'waiting: disconnected' or 'waiting: notice …'.
 * - else, if the table offers the action's retry: press it ('retry: <status>') unless the deadline
 *   (epoch ms) has passed by the time the evaluation runs ('late'), so an evaluation that starts or
 *   runs late never sends what the poll then reports as timed out (#383 path 4);
 * - else 'waiting'.
 */
export const resumePollScript = (deadline) => `(()=>{const d=document.querySelector('#table')?.contentDocument;if(${HOST_TURN_OPEN}){const conn=d.querySelector('#conn'),notice=d.querySelector('#action-notice'),on=Boolean(conn?.classList.contains('on')),closed=Boolean(notice&&!notice.hidden&&${JSON.stringify(CLOSED_DECISION_NOTICES)}.includes(notice.textContent));if(on&&!closed)return 'open';return on?'waiting: notice '+notice.textContent:'waiting: disconnected';}const r=d?.querySelector('#action-retry');if(!r||r.hidden||r.disabled)return 'waiting';if(Date.now()>=${Number(deadline)})return 'late';r.click();return 'retry: '+(d.querySelector('#action-status')?.textContent??'');})()`;

/**
 * Poll the table after resume until the host's decision is open (resumePollScript), one evaluation
 * per poll. A press of an offered retry sends the request the table still holds (a fold the app
 * server refused while the loop was down, so the relay never received it) to the resumed loop.
 * An evaluation that fails is recorded and polling goes on (#367 r7). No evaluation starts once the budget is spent, and the evaluation
 * itself presses no retry past the deadline (#383 path 4). On a timeout the error names the
 * retries pressed, the last observation and `describe()` (the manager's state).
 */
export async function pollResumedTurn({ evaluate, describe = () => "", budgetMs = 60000, intervalMs = 100,
  now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const deadline = now() + budgetMs;
  const retries = [];
  let last = null;
  for (;;) {
    if (now() >= deadline) {
      throw new Error(`journey state timeout ${describe()}; after resume, retries ${JSON.stringify(retries)} last ${last}`);
    }
    let seen = null;
    try { seen = await evaluate(resumePollScript(deadline)); } catch (error) { last = `evaluation failed: ${String(error?.message).slice(0, 200)}`; }
    if (seen === "open") return { retries, last };
    if (seen !== null) {
      last = seen;
      if (String(seen).startsWith("retry") && retries.length < 4) retries.push(seen);
    }
    await sleep(intervalMs);
  }
}
