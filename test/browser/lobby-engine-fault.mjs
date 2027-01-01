// The lobby journey's engine-fault pieces that run without a browser, so that
// test/lobby-engine-fault.test.js exercises the very code the journey runs (#383).
import fs from "node:fs";
import path from "node:path";
import { runExclusive, writeJsonAtomic } from "../../engine/state.js";
import { formatActionNotice } from "../../server/public/action-controller.js";
import http from "node:http";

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

/**
 * The app server at `target` behind a port of this process, which passes everything on as it is (with the
 * Host and Origin the app server checks, tools/app-server.js) but the host's event stream: that it hands over
 * a record (up to its blank line) at a time, in the relay's order. While it holds, a record stays here until
 * `release()`; the relay's heartbeats, which carry nothing, still go by, so the page's stream stays open.
 * `cut()` ends the stream and drops each new one until `mend()`, as a network that is gone for a while does;
 * from `mend()` on nothing is held.
 */
export async function openStreamGate(target) {
  const to = new URL(target), streams = new Set();
  let holding = false, down = false;
  const kept = [];
  const hand = ({ record, res }) => { if (!res.destroyed) res.write(`${record}\n\n`); };
  const server = http.createServer((req, res) => {
    if (down && new URL(req.url, to).pathname.endsWith("/events")) { req.socket.destroy(); return; }
    const headers = { ...req.headers, host: to.host };
    if (headers.origin) headers.origin = to.origin;
    const upstream = http.request({ hostname: to.hostname, port: to.port, method: req.method, path: req.url, headers, agent: false }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      if (!String(answer.headers["content-type"]).startsWith("text/event-stream")) { answer.pipe(res); return; }
      const decoder = new TextDecoder();
      let rest = "";
      streams.add(res);
      answer.on("data", (chunk) => {
        const records = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
        rest = records.pop();
        for (const record of records) {
          if (record.startsWith(":") || (!holding && !kept.length)) hand({ record, res });
          else kept.push({ record, res });
        }
      });
      // What the stream still holds is of no use once it has ended.
      const ended = () => { streams.delete(res); for (let i = kept.length - 1; i >= 0; i -= 1) if (kept[i].res === res) kept.splice(i, 1); res.end(); };
      answer.on("end", ended); answer.on("error", ended);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  /** A record as the page will read it: its kind, its id and its data. */
  const read = ({ record }) => {
    const field = (name) => record.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
    return { kind: field("event") ?? "message", id: Number(field("id") ?? 0), data: field("data") === undefined ? null : JSON.parse(field("data")) };
  };
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    get streams() { return streams.size; },
    hold() { holding = true; },
    cut() { down = true; for (const res of streams) res.destroy(); },
    mend() { down = false; holding = false; },
    /** The records held, oldest first. */
    held: () => kept.map(read),
    /** Hands over the oldest record held, and says what it was. */
    release() { const next = kept.shift(); if (!next) return null; hand(next); return read(next); },
    async close() { for (const res of streams) res.destroy(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); },
  };
}

/**
 * The dock of the host's open decision as the page has it, read in one browser evaluation: each button with
 * whether it is shown with a size, can be pressed and is what a click at its middle meets; and the retry and
 * the notice that may stand beside it.
 */
export const DOCK_SCRIPT = `(()=>{const d=document.querySelector('#table').contentDocument;const shown=(id)=>{const n=d.getElementById(id);if(!n)return null;const r=n.getBoundingClientRect();if(!n.getClientRects().length||!r.width||!r.height)return 'hidden';const at=d.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return (n.disabled?'disabled':'enabled')+(n.contains(at)?'':' covered by '+(at?at.id||at.className||at.tagName:'nothing'));};return JSON.stringify(Object.fromEntries(['btn-fold','btn-check','btn-call','btn-raise','btn-allin-only','action-retry','action-notice'].map((id)=>[id,shown(id)])));})()`;

/**
 * The table's notice as the host sees it (#397), one evaluation: its words, whether no style of its own or of a
 * box around it hides it (display, visibility, opacity), whether it is laid out with a size inside the table's
 * frame, whether that frame is inside the page, whether its words are painted where the host can see them:
 * the middle of their text is hit on the notice in the frame (a clip, an overlay or anything else that hides it
 * moves the hit away) and on the frame in the page; and how far their colour stands from what is behind them
 * (#479): the WCAG contrast of the colour its glyphs are filled with over the backgrounds of the boxes around it,
 * laid on each other. A gradient counts with each of its colour stops, and the worst of those is the answer. What is
 * not worked out counts as no contrast: a picture that is no gradient, a gradient with a colour not written as rgb,
 * and a box faded by its opacity; `unworked` then says which. A filter or a blend is not read. Read it once NOTICE_SETTLED holds.
 */
export const NOTICE_SCRIPT = `(()=>{const f=document.querySelector('#table'),w=f?.contentWindow,d=f?.contentDocument,n=d?.getElementById('action-notice');if(!n)return JSON.stringify(null);let styled=true;for(let a=n;a&&a.nodeType===1;a=a.parentElement){const s=w.getComputedStyle(a);if(s.display==='none'||s.visibility!=='visible'&&a===n||Number(s.opacity)===0)styled=false;}const canvas=d.createElement('canvas');canvas.width=canvas.height=1;const paint=canvas.getContext('2d',{willReadFrequently:true});const boxes=[];let faded=false;for(let a=n;a&&a.nodeType===1;a=a.parentElement){const s=w.getComputedStyle(a);boxes.unshift([s.backgroundColor,s.backgroundImage]);faded=faded||Number(s.opacity)<1;}const over=(base,colour,opacity)=>{paint.globalAlpha=1;paint.fillStyle='rgb('+base+')';paint.fillRect(0,0,1,1);paint.globalAlpha=opacity;paint.fillStyle=colour;paint.fillRect(0,0,1,1);return [...paint.getImageData(0,0,1,1).data].slice(0,3);};let backs=[[255,255,255]],unread=false;for(const [colour,image] of boxes){backs=backs.map((base)=>over(base,colour,1));if(image==='none')continue;const stops=image.match(/rgba?\\([^()]*\\)/g);if(!stops||/url\\(|color\\(|lab\\(|lch\\(|hsl\\(|hwb\\(/.test(image))unread=true;else backs=backs.concat(backs.flatMap((base)=>stops.map((stop)=>over(base,stop,1))));}const ink=w.getComputedStyle(n),fill=ink.webkitTextFillColor||ink.color;const light=(rgb)=>rgb.reduce((sum,value,i)=>{const c=value/255;return sum+[0.2126,0.7152,0.0722][i]*(c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4);},0);const ratio=(back)=>{const lights=[light(back),light(over(back,fill,1))].sort((a,b)=>b-a);return (lights[0]+0.05)/(lights[1]+0.05);};const unworked=faded?'a box of the notice is faded by its opacity':unread?'a background behind it is not a gradient of rgb colours':null;const contrast=unworked?1:Math.min(...backs.map(ratio));const r=n.getBoundingClientRect(),o=f.getBoundingClientRect();const range=d.createRange();range.selectNodeContents(n);const t=range.getBoundingClientRect(),x=t.left+t.width/2,y=t.top+t.height/2,at=t.width>0&&t.height>0?d.elementFromPoint(x,y):null,top=at?document.elementFromPoint(o.left+x,o.top+y):null;return JSON.stringify({text:n.textContent,hidden:n.hidden,styled,inFrame:r.width>0&&r.height>0&&r.right>0&&r.bottom>0&&r.left<w.innerWidth&&r.top<w.innerHeight,frameInPage:o.width>0&&o.height>0&&o.right>0&&o.bottom>0&&o.left<innerWidth&&o.top<innerHeight,contrast:Math.floor(contrast*100)/100,unworked,painted:Boolean(at&&n.contains(at)&&top===f),hit:at?(at.id||at.className||at.localName):null});})()`;

/** Whether the notice is there and no animation or transition of it or of a box around it is still running. */
export const NOTICE_SETTLED = `(()=>{const d=document.querySelector('#table')?.contentDocument,n=d?.getElementById('action-notice');return Boolean(n)&&!d.getAnimations().some((a)=>a.playState!=='finished'&&a.effect?.getComputedTiming().iterations!==Infinity&&a.effect?.target?.contains(n));})()`;

/** The dock the engine's \`legal\` (engine/hand.js legalFor) asks for: the seat folds, checks or calls, and raises where it may. */
export function dockOf({ canCheck, canRaise, minRaiseTo, maxRaiseTo }) {
  const shortAllIn = minRaiseTo > maxRaiseTo, raise = canRaise ? "enabled" : "disabled";
  return { "btn-fold": "enabled", "btn-check": canCheck ? "enabled" : "hidden", "btn-call": canCheck ? "hidden" : "enabled",
    "btn-raise": shortAllIn ? "hidden" : raise, "btn-allin-only": shortAllIn ? raise : "hidden", "action-retry": "hidden", "action-notice": "hidden" };
}
