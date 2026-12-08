import { finishJourney, selfTestJourney, cleanupJourney, EMBED_FIT_SCRIPT, assertEmbedFit } from './journey-exit.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startAppService } from "../../tools/app-service.js";
import { HOST_TURN_OPEN, damageEngineState, pollResumedTurn, resumePollScript } from "./lobby-engine-fault.mjs";
import { formatActionNotice } from "../../server/public/action-controller.js";
import {
  inspectStudyService,
  stopStudyService,
} from "../../tools/study-service.js";
import {
  createBrowserWorkspace,
  runOwnedCommand,
  hashTree,
} from "../helpers/learning-browser-fixture.mjs";
export const requiredJourneyChecks = [
  "missing-module-visible-error",
  "bare-lobby-no-init",
  "help-menu-focus-return",
  "training-preset-selection",
  "mode-ai-selection",
  "deal-bias-selection-restart",
  "pause-resume",
  "host-iframe-survives-error-resume",
  "host-embed-fit",
  "setup-back-no-resume",
  "menu-close-reopen",
  "pause-lock-immediate",
  "restart-new-id",
  "abort-summary",
  "final-overlay-ended",
  "completed-review-reload",
  "finished-landing-lobby",
  "command-reconnect",
  "study-paused-roundtrip",
  "keyboard-mobile",
  "real-user-store-unchanged",
  "owned-cleanup",
  "hand-result-hold-respected",
  "pause-during-ai-interval",
  "skip-advances",
  "tournament-level-clock",
  "tournament-level-paused",
];
// One drive of the engine-fault fold, checked and pressed in the same evaluation so the decision
// cannot close in between: press the action's retry if the table offers one (a transient refusal
// of the POST), else fold if the host's decision is open. Sending disables fold at once, so a
// repeated drive does not send twice. #320: the deal is random; with a check available the first
// press only arms fold and sends nothing, so press again. A fetch wrapper in the table frame
// counts the action POSTs (__faultPosts, for a timeout's report) until __faultRestore() puts
// fetch back.
const FOLD_DRIVE = `(() => {
  const w = document.querySelector('#table').contentWindow, d = w.document;
  if (!w.__faultPosts) {
    const posts = w.__faultPosts = [], original = w.fetch;
    w.__faultRestore = () => { w.fetch = original; };
    w.fetch = function (url, options) {
      if (options?.method === 'POST' && /\\/action$/.test(String(url))) posts.push(JSON.parse(options.body).action);
      return original.apply(this, arguments);
    };
  }
  const fold = d.querySelector('#btn-fold'), bar = d.querySelector('#action-bar'), retry = d.querySelector('#action-retry');
  let did = null;
  if (retry && !retry.hidden && !retry.disabled) { retry.click(); did = 'retry'; }
  else if (!bar.hidden && !fold.disabled) { fold.click(); if (fold.classList.contains('is-armed')) fold.click(); did = 'fold'; }
  return JSON.stringify({ did, bar: !bar.hidden, fold: fold.disabled ? 'disabled' : fold.classList.contains('is-armed') ? 'armed' : 'enabled',
    posts: w.__faultPosts.length, status: d.querySelector('#action-status').textContent });
})()`;
export async function runLobbyJourney(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const workspace = createBrowserWorkspace(),
    root = workspace.root;
  const userStore = path.resolve("game"),
    before = hashTree(userStore),
    session = `lobby-${randomUUID()}`;
  let app, outdatedServer;
  const checks = [];
  let failure;
  const browser = async (args) => {
    const r = await runOwnedCommand(
      "npx",
      [
        "--yes",
        "--prefer-offline",
        "agent-browser@0.36.0",
        "--session",
        session,
        "--json",
        ...args,
      ],
      { timeoutMs: 45000 },
    );
    assert.equal(
      r.exitCode,
      0,
      `${args[0]} (timeout=${r.timedOut}, signal=${r.signal}, spawn=${r.spawnError}): ${r.stderr} ${r.stdout.replace(/token=[^\s"&]+/g, "token=[redacted]")}`,
    );
    const result = JSON.parse(r.stdout);
    assert.notEqual(result.success, false, JSON.stringify(result));
    return result.data;
  };
  const evaluate = async (expr) => {
    const data = await browser(["eval", expr]);
    return data?.result ?? data;
  };
  const check = (name) => checks.push(name);
  const wait = async (predicate, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("journey state timeout " + app.manager.snapshot().state);
  };
  const state = (expected, timeoutMs) =>
    wait(
      () =>
        app.manager.snapshot().state === expected &&
        !app.manager.snapshot().pendingRequestId,
      timeoutMs,
    );
  const click = async (selector) => {
    await browser(["snapshot", "-i"]);
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block:'center'})`,
    );
    await browser(["click", selector]);
  };
  const readEngine = () =>
    JSON.parse(
      fs.readFileSync(path.join(app.manager.current.sessionDir, "state.json")),
    );
  try {
    app = await startAppService(root, {
      resolver: async () => ({ player: null, upper: null, notices: [] }),
    });
    app.manager.setPrefill({pace:'instant'});
    // Reproduce an already-running server whose allowlist predates the UI update.
    outdatedServer = http.createServer(async (req, res) => {
      if (req.url === '/shared/game-setup.js') {
        res.writeHead(404, {'content-type':'application/json'});
        res.end('{"code":"NOT_FOUND"}');
        return;
      }
      const response = await fetch(app.origin + req.url);
      res.writeHead(response.status, {'content-type':response.headers.get('content-type')});
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise(resolve => outdatedServer.listen(0, '127.0.0.1', resolve));
    await browser(['open', `http://127.0.0.1:${outdatedServer.address().port}/`]);
    await wait(() => evaluate("document.querySelector('#status').textContent==='로비를 불러오지 못했습니다'"));
    assert.equal(await evaluate("document.querySelector('#start').disabled"), true);
    assert.match(await evaluate("document.querySelector('#error').textContent"), /로비 서버를 다시 실행/);
    check('missing-module-visible-error');
    await new Promise(resolve => outdatedServer.close(resolve));
    outdatedServer = null;
    await browser(["open", app.url]);
    await browser(["set", "viewport", "1280", "900"]);
    await browser(["snapshot", "-i"]);
    await wait(() =>
      evaluate("document.querySelector('#status').textContent==='로비'"),
    );
    assert.equal(app.manager.snapshot().gameId, null);
    assert.equal(await evaluate("location.hash"), "");
    check("bare-lobby-no-init");
    await browser(["screenshot", path.join(outDir, "lobby.png")]);
    // Keyboard: menu → 도움말 → close: focus lands back on the visible menu button.
    await browser(["focus", "#help-menu"]);await browser(["press", "Enter"]);
    await wait(() => evaluate("!document.querySelector('#help-menu-list').hidden"));
    await browser(["focus", "#open-help"]);await browser(["press", "Enter"]);
    await wait(() => evaluate("!!document.querySelector('#help-panel[open]')"));
    await evaluate("document.querySelector('#help-panel .help-close').click()");
    await wait(() => evaluate("!document.querySelector('#help-panel[open]') && document.activeElement?.id==='help-menu'"));
    check("help-menu-focus-return");
    await browser(["set", "viewport", "390", "844"]);
    const lobbyTargets = await evaluate("[...document.querySelectorAll('#setup button, #setup select, #setup input, #setup summary, .app-header button')].filter(n=>n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden'&&!n.closest('[hidden]')).filter(n=>n.type!=='radio'&&n.type!=='checkbox').map(n=>({id:n.id||n.name||n.className,h:Math.round(n.getBoundingClientRect().height)})).filter(t=>t.h<44)");
    assert.deepEqual(lobbyTargets, [], "every lobby control is a 44px target on a phone");
    await browser(["set", "viewport", "1280", "900"]);
    // #351: the training preset. From a form that differs from it (chip stack, another hand count and
    // pace) one click sets the comparable configuration, and changing a field releases it. The progress
    // line counts this fresh store's comparable hands: none yet. Then the form goes back to exactly the
    // state the rest of this journey was written for (prefill pace: instant, 20 hands, BB stack).
    const FORM_STATE = `JSON.stringify(Object.fromEntries([...['cashStackUnit','stackBb','hands','pace','aiCount','opponentRuntime','showdownPolicy','replayReveal','dealBias']
      .map((name) => [name, document.querySelector('[name=' + name + ']').value]), ['mode', document.querySelector('[name=mode]:checked').value],
      ['mirrorSelf', document.querySelector('[name=mirrorSelf]').checked], ['exploitSelf', document.querySelector('[name=exploitSelf]').checked]]))`;
    const pressed = () => evaluate("document.querySelector('#training-preset').getAttribute('aria-pressed')");
    const initialForm = JSON.parse(await evaluate(FORM_STATE));
    assert.equal(initialForm.pace, "instant", "fixture: the prefill pace this journey relies on");
    await wait(() => evaluate("!document.querySelector('#training-progress').hidden"));
    assert.equal(await evaluate("document.querySelector('#training-progress').textContent"), "비교 가능한 핸드 0 / 200 (6인 · 100BB · 정책 v3)");
    await evaluate("document.querySelector('.lobby-details').open = true");
    await browser(["select", "[name=cashStackUnit]", "chips"]);
    await browser(["fill", 'input[name="hands"]', "30"]);
    await browser(["select", "[name=pace]", "slow"]);
    assert.equal(await pressed(), "false");
    await click("#training-preset");
    assert.deepEqual(JSON.parse(await evaluate(FORM_STATE)), { cashStackUnit: "bb", stackBb: "100", hands: "50", pace: "fast", aiCount: "5",
      opponentRuntime: "policy", showdownPolicy: "open", replayReveal: "all", dealBias: "off", mode: "cash-training", mirrorSelf: false, exploitSelf: false });
    assert.equal(await pressed(), "true");
    assert.equal(await evaluate("document.querySelector('#cash-chip-field').hidden && !document.querySelector('#cash-bb-field').hidden"), true);
    assert.match(await evaluate("document.querySelector('#setup-summary').textContent"), /50핸드/);
    await browser(["screenshot", path.join(outDir, "lobby-training-preset.png")]);
    await browser(["fill", 'input[name="hands"]', "40"]);
    await wait(async () => (await pressed()) === "false");
    await browser(["select", "[name=pace]", initialForm.pace]);
    await browser(["fill", 'input[name="hands"]', initialForm.hands]);
    await browser(["select", "[name=cashStackUnit]", initialForm.cashStackUnit]);
    await evaluate("document.querySelector('.lobby-details').open = false");
    assert.deepEqual(JSON.parse(await evaluate(FORM_STATE)), initialForm);
    check("training-preset-selection");
    assert.equal(await evaluate("document.querySelector('[name=dealBias]').value"), "off");
    await browser(["select", "[name=dealBias]", "strong"]);
    await click("#start");
    await state("playing");
    assert.equal(readEngine().config.dealBias, "strong");
    assert.equal(app.manager.snapshot().setup.dealBias, "strong");
    const players = JSON.parse(
      fs.readFileSync(
        path.join(app.manager.current.sessionDir, "players.json"),
      ),
    );
    assert.equal(players.length, 6);
    check("mode-ai-selection");
    // Keep authentication identity valid so the action reaches the real loop.
    // Damage only this owned fixture while an actual user action is pending.
    // The real loop fails and cleans up; restore the bytes before ordinary resume.
    // #367: wait for the host's own turn. Before it reaches the table a fold press finds no open
    // decision and sends nothing. If no engine step then reads the damage (it went in after the
    // last AI step, or an AI step that had already read state.json wrote the good bytes back over
    // it), the loop waits on the host for good and the state wait below times out on playing.
    // Up to five AI seats can act before the host's first decision; give that its own 60 s,
    // apart from the fault's budgets below.
    await wait(()=>evaluate(HOST_TURN_OPEN), 60000);
    await evaluate("window.__recoveryDocument=document.querySelector('#table').contentDocument");
    // TEMP #383 probe (the next commit removes it): LOBBY_FAULT_PROBE=lost|refused runs path 3 or
    // path 1 of #383 in the real browser. A fetch wrapper in the table frame records every action
    // POST; 'lost' drops the action responses and, from the first one, blocks the table's reads and
    // event-stream reconnects until lifted; 'refused' holds the first action POST until released
    // (with the controller's own abort signal, so a release after its 8 s deadline fails the probe).
    const PROBE=process.env.LOBBY_FAULT_PROBE??'refused',probeLog=[];let probeKill=null,probeRequestId=null;
    const probeActions=async()=>JSON.parse(await evaluate("JSON.stringify(document.querySelector('#table').contentWindow.__probe.actions)"));
    const PROBE_TABLE="(()=>{const d=document.querySelector('#table').contentDocument,q=(s)=>d.querySelector(s);return JSON.stringify({bar:!q('#action-bar').hidden,fold:!q('#btn-fold').disabled,retry:!q('#action-retry').hidden&&!q('#action-retry').disabled,conn:q('#conn').className,notice:q('#action-notice').hidden?null:q('#action-notice').textContent,status:q('#action-status').textContent,actions:document.querySelector('#table').contentWindow.__probe?.actions?.length});})()";
    const probeWait=(predicate,ms,what)=>wait(predicate,ms).catch(async(error)=>{
      const table=await evaluate(PROBE_TABLE).catch((e)=>`unreadable: ${e?.message}`);
      throw new Error(`${error.message}; probe ${PROBE} waiting for ${what}; table ${table}; log ${JSON.stringify(probeLog)}`);
    });
    const RETRY_ON_OFFER="(()=>{const r=document.querySelector('#table').contentDocument.querySelector('#action-retry');return Boolean(r&&!r.hidden&&!r.disabled);})()";
    if (PROBE) await evaluate(`(() => {
      const w=document.querySelector('#table').contentWindow, original=w.fetch;
      const lost=${JSON.stringify(PROBE==='lost')};
      const p=w.__probe={blockReads:false,holdEvents:false,loseResponses:lost,actions:[],heldEvents:[],release:null};
      const record=(row)=>async(r)=>{row.status=r.status;try{row.code=(await r.clone().json()).code??null;}catch{row.code='unreadable';}return r;};
      w.fetch=function(url,options){
        const u=String(url);
        if(p.blockReads&&/\\/(snapshot|action-status)(\\?|$)/.test(u))return Promise.reject(new TypeError('probe: read blocked'));
        if(p.holdEvents&&/\\/events(\\?|$)/.test(u))return new Promise((resolve)=>p.heldEvents.push(()=>resolve(original.call(w,url,options))));
        if(options?.method==='POST'&&/\\/action$/.test(u)){
          const row={body:JSON.parse(options.body)},first=p.actions.length===0;p.actions.push(row);
          const go=(init=options)=>original.call(w,url,init).then(record(row),(e)=>{row.error=String(e?.name);throw e;});
          if(lost&&first){p.blockReads=true;p.holdEvents=true;}
          if(!lost&&first)return new Promise((resolve)=>{p.release=resolve;}).then(()=>go());
          if(p.loseResponses)return go().then(()=>{row.lost=true;throw new TypeError('probe: response lost');});
          return go();
        }
        return original.call(w,url,options);
      };
      p.lift=()=>{p.blockReads=false;p.holdEvents=false;for(const resume of p.heldEvents.splice(0))resume();};
    })()`);
    const sessionDir=app.manager.current.sessionDir,engineFile=path.join(sessionDir,'state.json');
    let engineBeforeFault=null;
    const beforeFault=app.manager.snapshot();
    try {
      // Under the engine's own mutex (lobby-engine-fault.mjs), so no engine step can be between
      // its read and its write of state.json while the damage goes in. The callback is
      // synchronous, so the in-process loop cannot fail between the playing check and the write.
      damageEngineState(sessionDir,{beforeWrite:(bytes)=>{
        assert.equal(app.manager.snapshot().state,'playing','the loop is still playing when the engine damage goes in');
        engineBeforeFault=bytes;
      }});
      // Drive the fold until the loop fails into error: 20 s for a fold press, then 20 s from the
      // first one, so a slow browser evaluation does not use up the loop's time. Retries do not
      // extend it. Whichever engine call reads the damage first (the fold's step, or a recovery
      // read after a relay fault) is the error this step needs. On a timeout, name the branch a
      // recurrence took: what the presses did, what the table showed last (with the count of
      // action POSTs), and whether the damage is still on disk. The manager's state decides the
      // step, not the browser: a drive whose evaluation fails is recorded as the last observation
      // and the loop keeps polling, so a browser hiccup after the fold went out cannot fail a
      // fault that has succeeded.
      const presses=[];let last=null,foldAt=null;
      // TEMP #383 probe 'refused': once the fold is held, kill the relay; the loop's recovery read
      // finds the damage and fails into error; then let the held fold reach the app server.
      const startKill=()=>(async()=>{
        const lock=JSON.parse(fs.readFileSync(path.join(sessionDir,'lock.json'),'utf8'));
        process.kill(lock.serverPid,'SIGKILL');probeLog.push(`killed relay ${lock.serverPid} at ${Date.now()-foldAt} ms`);
        for(const until=Date.now()+20000;Date.now()<until&&app.manager.snapshot().state!=='error';)await new Promise((r)=>setTimeout(r,50));
        probeLog.push(`manager ${app.manager.snapshot().state} at ${Date.now()-foldAt} ms`);
        await evaluate("document.querySelector('#table').contentWindow.__probe.release()");
        probeLog.push(`released at ${Date.now()-foldAt} ms`);
      })();
      for (const started=Date.now(); !(app.manager.snapshot().state==='error' && !app.manager.snapshot().pendingRequestId);) {
        if (Date.now()>(foldAt??started)+20000) {
          let damage;
          try {damage=JSON.parse(fs.readFileSync(engineFile)).seats===null?'present':'gone';} catch (e) {damage=`unreadable: ${e.code??e.message}`;}
          throw new Error(`journey state timeout ${app.manager.snapshot().state}; engine-fault presses ${JSON.stringify(presses)} last ${last}, damage ${damage}`);
        }
        if (app.manager.snapshot().state==='playing') {
          let drove=null;
          try {drove=await evaluate(FOLD_DRIVE);} catch (error) {last=`evaluation failed: ${String(error?.message).slice(0,200)}`;}
          if (drove!==null) {
            last=drove;
            const {did}=JSON.parse(drove);
            if (did && presses.length<6) presses.push(drove);
            if (did==='fold') foldAt??=Date.now();
            if (did==='fold' && PROBE==='refused' && !probeKill) probeKill=startKill();
          }
        }
        await new Promise((r)=>setTimeout(r,100));
      }
      if (probeKill) await probeKill;
      // Best effort: the wrapper only counts POSTs and passes every call through, so a table
      // that keeps it changes nothing for the later steps.
      await evaluate("document.querySelector('#table').contentWindow.__faultRestore?.()").catch(()=>{});
      if (PROBE) {
        // Both probes: the loop is down, the table holds the fold with only its retry on offer.
        await probeWait(()=>evaluate(RETRY_ON_OFFER),20000,'the retry on offer after the error');
        const rows=await probeActions();probeLog.push(`after error: actions ${JSON.stringify(rows)}`);
        probeRequestId=rows[0]?.body?.requestId;
        if (PROBE==='refused') {
          assert.deepEqual({status:rows[0]?.status,code:rows[0]?.code},{status:409,code:'GAME_PAUSED'},`probe: the held fold met the app server's refusal ${JSON.stringify(probeLog)}`);
          // The controller itself handled that refusal (not its own timeout): the table shows its notice.
          const table=JSON.parse(await evaluate(PROBE_TABLE));probeLog.push(`refused table ${JSON.stringify(table)}`);
          assert.equal(table.notice,formatActionNotice({code:'GAME_PAUSED'}),`probe: the table shows the GAME_PAUSED notice ${JSON.stringify(probeLog)}`);
        }
        else assert.equal(rows[0]?.status,200,`probe: the relay accepted the fold whose response was lost ${JSON.stringify(probeLog)}`);
        assert.equal(await evaluate(HOST_TURN_OPEN),false,'probe: fold is locked while the retry is on offer');
      }
      // The error is the engine's: every engine command on seats: null answers code ERROR, which
      // the manager reports as both error and errorDetail.run. A relay fault that ends the run
      // reports its own code, and an uncoded exception reaches error as SESSION_FAILED.
      const faulted=app.manager.snapshot();
      assert.deepEqual({error:faulted.error,run:faulted.errorDetail?.run},{error:'ERROR',run:'ERROR'},`the loop failed on the damaged engine state: ${JSON.stringify({error:faulted.error,errorDetail:faulted.errorDetail,presses})}`);
      assert.equal(app.manager.session,null);
      const unavailable=await fetch(`${app.origin}/api/game/${beforeFault.gameId}/events`,{headers:{authorization:`Bearer ${app.token}`,'x-game-epoch':beforeFault.gameEpoch}});
      assert.equal(unavailable.status,503);assert.equal((await unavailable.json()).code,'SESSION_UNAVAILABLE');
    } finally {if(engineBeforeFault)fs.writeFileSync(engineFile,engineBeforeFault);}
    // The manager reaches error before the browser's polling render does. Wait
    // for the actual recovery control to own its click point after layout.
    await wait(()=>evaluate(`(() => {
      const button=document.querySelector('#recover');
      if(!button || button.hidden || button.disabled || document.body.classList.contains('has-game'))return false;
      const r=button.getBoundingClientRect();
      return r.width>0 && r.height>0 && button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    })()`));
    await click('#recover');await state('playing');
    // A press the relay refused while the loop was stopping (a relay fault's recovery read can
    // find the damage before the fold arrives) leaves the restored decision holding the host's
    // fold as an intent the relay never received: the table offers only its retry and fold stays
    // disabled. The poll presses that retry, so the fold reaches the resumed loop and the host's
    // next decision opens; it takes a decision as open only on a connected table that does not
    // show a closed-decision notice (STALE_DECISION, DECISION_CLOSED), and presses no retry past
    // its deadline (lobby-engine-fault.mjs, #383). As in
    // the fault loop, an evaluation that fails is recorded and polling goes on, since this loop
    // issues evaluations the step before #367 did not.
    if (PROBE==='lost') {
      // Path 3: the resumed loop applies the fold the relay had accepted ...
      await probeWait(()=>{try{const r=JSON.parse(fs.readFileSync(path.join(sessionDir,'ui-action-receipt.json'),'utf8'));return r.requestId===probeRequestId&&r.phase==='consumed';}catch{return false;}},30000,'the accepted fold consumed');
      probeLog.push('resumed loop consumed the accepted fold');
      assert.equal(await evaluate(RETRY_ON_OFFER),true,'probe: the stale table still offers the retry');
      await evaluate("document.querySelector('#table').contentWindow.__probe.loseResponses=false");
      // ... the poll as it is on main presses the retry, which is answered STALE_DECISION ...
      const OLD_RESUME_POLL=`(()=>{if(${HOST_TURN_OPEN})return 'open';const d=document.querySelector('#table')?.contentDocument,r=d?.querySelector('#action-retry');if(!r||r.hidden||r.disabled)return 'waiting';r.click();return 'retry: '+(d.querySelector('#action-status')?.textContent??'');})()`;
      const pressed=await evaluate(OLD_RESUME_POLL);probeLog.push(`main poll: ${pressed}`);
      assert.match(pressed,/^retry/);
      // Wait for the exact notice of the STALE_DECISION answer with the old decision's fold enabled.
      const STALE=formatActionNotice({code:'STALE_DECISION'});
      await probeWait(()=>evaluate(`(()=>{const d=document.querySelector('#table').contentDocument,n=d.querySelector('#action-notice');return Boolean(n&&!n.hidden&&n.textContent===${JSON.stringify(STALE)}&&${HOST_TURN_OPEN});})()`),20000,'the STALE_DECISION notice on the stale view');
      const rows=await probeActions();probeLog.push(`after retry: actions ${JSON.stringify(rows.slice(-1))}`);
      assert.deepEqual({status:rows.at(-1)?.status,code:rows.at(-1)?.code,requestId:rows.at(-1)?.body?.requestId},{status:409,code:'STALE_DECISION',requestId:probeRequestId});
      // ... and then takes the stale view for an open decision, where the new poll waits: both
      // predicates and the table, in one evaluation. The table is disconnected here, so this checks
      // the connection guard; the notice guard on a connected table is the unit test's.
      const seen=JSON.parse(await evaluate(`JSON.stringify({table:JSON.parse(${PROBE_TABLE}),main:${OLD_RESUME_POLL.replace(/r\.click\(\);/,'')},next:${resumePollScript(Date.now()+60000)}})`));
      probeLog.push(`stale view ${JSON.stringify(seen)}`);
      assert.equal(seen.main,'open',`probe RED: the poll as on main takes the stale view for an open decision ${JSON.stringify(probeLog)}`);
      assert.equal(seen.next,'waiting: disconnected',`probe GREEN: the new poll waits on the stale view ${JSON.stringify(probeLog)}`);
      await evaluate("document.querySelector('#table').contentWindow.__probe.lift()");
    }
    if (PROBE==='refused') {
      // Path 1: after resume the table reconnects and still offers only the retry of the refused fold.
      await probeWait(()=>evaluate(`(()=>${RETRY_ON_OFFER}&&document.querySelector('#table').contentDocument.querySelector('#conn').classList.contains('on'))()`),60000,'the reconnected table offering the retry');
      assert.equal(await evaluate(HOST_TURN_OPEN),false,'probe: fold stays locked on the restored decision');
      probeLog.push('after resume: connected, retry on offer, fold locked');
    }
    const resumed=await pollResumedTurn({evaluate,describe:()=>`${app.manager.snapshot().state}${PROBE?` probe ${JSON.stringify(probeLog)}`:''}`});
    if (PROBE) {
      const rows=await probeActions();
      probeLog.push(`poll: ${JSON.stringify(resumed)}; last action ${JSON.stringify(rows.at(-1))}`);
      assert.equal(await evaluate("document.querySelector('#table').contentDocument.querySelector('#conn').classList.contains('on')"),true);
      if (PROBE==='refused') {
        assert.equal(resumed.retries.length,1,'probe: the poll pressed the retry of the refused fold');
        assert.equal(rows.at(-1)?.status,200,'probe: the retry was accepted');
        assert.deepEqual(rows.at(-1)?.body,rows[0].body,'probe: the retry sent the refused request unchanged');
      }
      console.log(`PROBE ${PROBE} PASS ${JSON.stringify(probeLog)}`);
    }
    assert.equal(app.manager.snapshot().gameId,beforeFault.gameId);
    assert.equal(await evaluate("document.querySelector('#table').contentDocument===window.__recoveryDocument && !document.querySelector('#game').hidden"),true);
    check('host-iframe-survives-error-resume');
    const embedStates = [];
    const measureEmbed = async (stateName, expectResult = false) => {
      for (const [width, height] of [[1280, 800], [390, 667]]) {
        await browser(["set", "viewport", String(width), String(height)]);
        await wait(async () => (await evaluate(EMBED_FIT_SCRIPT)) !== null);
        const fit = await evaluate(EMBED_FIT_SCRIPT);
        await browser(["screenshot", path.join(outDir, `host-embed-${stateName}-${width}x${height}.png`)]);
        assertEmbedFit(fit, `host ${stateName} ${width}x${height}`);
        if (expectResult) assert.ok(fit.result, `the held result is on screen: ${JSON.stringify(fit)}`);
        embedStates.push(`${stateName}-${width}x${height}`);
      }
      await browser(["set", "viewport", "1280", "900"]);
    };
    await measureEmbed("turn");
    // R3: the menu opens and the table locks at the click, while the pause POST is
    // still held; closing the menu keeps the lock until the pause settles.
    await evaluate(`(() => {
      const original = window.fetch;
      window.__pauseGate = new Promise((resolve) => { window.__releasePause = resolve; });
      window.fetch = async (url, options) => {
        if (String(url) === '/api/commands' && options?.method === 'POST' && JSON.parse(options.body).kind === 'pause') {
          window.fetch = original;
          await window.__pauseGate;
        }
        return original(url, options);
      };
    })()`);
    await click("#menu");
    assert.deepEqual(await evaluate("({open:document.querySelector('#pause-dialog').open,inert:document.querySelector('#table').inert,veil:!document.querySelector('#table-lock').hidden})"),{open:true,inert:true,veil:true});
    // Closed with the menu's own button: an Esc cancel here followed by the later
    // viewport emulation change and Esc (keyboard-mobile) hung headless Chrome's
    // renderer in agent-browser (Page.enable unanswered); the button path does not.
    await click("#close-menu");
    assert.deepEqual(await evaluate("({open:document.querySelector('#pause-dialog').open,inert:document.querySelector('#table').inert,veil:!document.querySelector('#table-lock').hidden})"),{open:false,inert:true,veil:true});
    await evaluate("window.__releasePause()");
    await state("paused");
    // A menu the user dismissed while pausing stays closed; the table stays locked.
    await wait(() => evaluate("!document.querySelector('#pause-dialog').open && document.querySelector('#table').inert && document.querySelector('#table-lock').hidden && !document.querySelector('#menu').disabled"));
    await click("#menu");
    await wait(() => evaluate("document.querySelector('#pause-dialog').open && document.activeElement?.id==='resume'"));
    check('pause-lock-immediate');
    // Paused with the menu open: the same fit, the table locked under the menu.
    await measureEmbed("paused");
    assert.deepEqual(embedStates, ["turn-1280x800", "turn-390x667", "paused-1280x800", "paused-390x667"]);
    check('host-embed-fit');
    const paused = hashTree(app.manager.current.sessionDir);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(hashTree(app.manager.current.sessionDir), paused);
    await click("#modes");
    await click("#back");
    assert.equal(app.manager.snapshot().state, "paused");
    check("setup-back-no-resume");
    await click("#close-menu");
    assert.equal(app.manager.snapshot().state, "paused");
    await click("#menu");
    check("menu-close-reopen");
    await browser(["set", "viewport", "360", "800"]);
    await browser(["press", "Escape"]);
    assert.equal(app.manager.snapshot().state, "paused");
    assert.ok(await evaluate("document.documentElement.scrollWidth<=360"));
    await click("#menu");
    check("keyboard-mobile");
    await click("#resume");
    await state("playing");
    await click("#menu");
    await state("paused");
    check("pause-resume");
    await browser(["reload"]);
    await wait(() =>
      evaluate("document.querySelector('#status').textContent==='일시정지'"),
    );
    check("command-reconnect");
    await click("#study");
    await browser(["tab", "t1"]);
    assert.equal(app.manager.snapshot().state, "paused");
    check("study-paused-roundtrip");
    await click("#menu");
    const old = app.manager.snapshot().gameId;
    await click("#restart");
    await click("#confirm-yes");
    await state("playing");
    assert.notEqual(app.manager.snapshot().gameId, old);
    assert.equal(readEngine().config.dealBias, "strong");
    check("deal-bias-selection-restart");
    check("restart-new-id");
    await click("#menu");
    await state("paused");
    await click("#modes");
    await browser(["check", 'input[value="tournament"]']);
    await browser(["select", "#ai-count", "8"]);
    // Interrupt a receipt read after mode replacement was submitted. The UI
    // must reconcile its persisted command and leave the setup screen.
    await evaluate(`(() => {
      const original = window.fetch;
      window.__receiptDisconnected = false;
      window.fetch = async (url, options) => {
        if (!window.__receiptDisconnected && String(url).startsWith('/api/commands/')) {
          window.__receiptDisconnected = true;
          throw new TypeError('fetch failed');
        }
        return original(url, options);
      };
    })()`);
    await click("#start");
    await click("#confirm-yes");
    await state("playing");
    await wait(() => evaluate("window.__receiptDisconnected && document.querySelector('#setup').hidden && !sessionStorage.getItem('holdem.app.command.v1')"));
    assert.equal(
      JSON.parse(
        fs.readFileSync(
          path.join(app.manager.current.sessionDir, "players.json"),
        ),
      ).length,
      9,
    );
    // A lobby tournament levels up by play time (two minutes by default). The
    // embedded table hides its top bar, so the header carries the countdown.
    assert.equal(readEngine().config.levelMinutes, 2);
    assert.equal(readEngine().config.levelEvery, null);
    await wait(() => evaluate("/다음 레벨 \\d+:\\d{2}/.test(document.querySelector('#shell-context')?.textContent ?? '')"), 30000);
    check("tournament-level-clock");
    await click("#menu");
    await state("paused");
    await wait(() => evaluate("(document.querySelector('#shell-context')?.textContent ?? '').includes('다음 레벨 일시정지')"));
    check("tournament-level-paused");
    await evaluate("window.__endingFrame=document.querySelector('#table').contentDocument");
    await click("#end");
    await click("#confirm-yes");
    await state("ended");
    assert.equal(readEngine().result, "abort");
    await wait(() =>
      evaluate(
        "document.querySelector('#result-message').textContent.includes('중도 종료')",
      ),
    );
    check("abort-summary");
    await wait(()=>evaluate("document.querySelector('#table').contentDocument.querySelector('#review-overlay')?.hidden===false"));
    assert.equal(await evaluate("!document.querySelector('#game').hidden && document.querySelector('#table').contentDocument===window.__endingFrame"),true);
    check("final-overlay-ended");
    await click("#result-modes");
    await browser(["check", 'input[value="cash-training"]']);
    await browser(["select", "#ai-count", "1"]);
    await click("summary");
    await browser(["fill", 'input[name="hands"]', "1"]);
    await evaluate(
      "window.lobbyDebug=[];document.querySelector('form').addEventListener('submit',()=>window.lobbyDebug.push('submit'));document.querySelector('#start').addEventListener('click',()=>window.lobbyDebug.push('click'));window.addEventListener('error',e=>window.lobbyDebug.push(e.message));",
    );
    await click("#start");
    await state("playing");
    for (
      let i = 0;
      i < 120 && app.manager.snapshot().state !== "completed";
      i++
    ) {
      await evaluate(
        "(()=>{const d=document.querySelector('#table').contentDocument;const b=d?.querySelector('#btn-fold');if(b&&!b.disabled)b.click();})()",
      );
      await new Promise((r) => setTimeout(r, 200));
    }
    await state("completed");
    await click("#review");
    await wait(() =>
      evaluate(
        "document.querySelector('#table').contentDocument.querySelector('#action-status')?.textContent==='종료된 게임 기록입니다.'",
      ),
    );
    // A page opened on a finished game lands on the lobby (#286); the result
    // card and its record are one click away.
    await browser(["reload"]);
    await state("completed");
    await wait(() =>
      evaluate(
        "!document.querySelector('#setup').hidden && document.querySelector('#result').hidden && document.querySelector('#game').hidden && !document.querySelector('#table').getAttribute('src') && document.querySelector('#back').textContent==='직전 게임 결과 보기'",
      ),
    );
    check("finished-landing-lobby");
    await browser(["screenshot", path.join(outDir, "finished-landing.png")]);
    await click("#back");
    await wait(() =>
      evaluate(
        "!document.querySelector('#result').hidden && document.querySelector('#setup').hidden && /terminal=1/.test(document.querySelector('#table').getAttribute('src') ?? '')",
      ),
    );
    await click("#review");
    await wait(()=>evaluate("document.querySelector('#table').contentDocument.querySelector('#review-close')!==null"));
    assert.equal(await evaluate("document.querySelector('#table').inert"),false);
    await browser(['frame','#table']);await browser(['snapshot','-i']);await browser(['click','#review-close']);await browser(['frame','main']);
    check("completed-review-reload");
    await browser(["screenshot", path.join(outDir, "completed.png")]);
    // Exercise real app -> loop pacing, not a mocked skip method.
    await click('#result-modes');
    await evaluate("document.querySelector('details').open=true");
    await browser(['fill','input[name="hands"]','4']);
    await browser(['select','[name="pace"]','fast']);
    await browser(['select','#ai-count','1']);
    await evaluate(`(() => {
      window.__pace={paused:false,skipClicked:false,resultPaused:false};
      window.__paceDriver=setInterval(()=>{
        const doc=document.querySelector('#table')?.contentDocument;if(!doc)return;
        if(document.querySelector('#status')?.textContent!=='게임 중')return;
        const thinking=doc.querySelector('#thinking'),menu=document.querySelector('#menu');
        if(!window.__pace.paused && thinking && !thinking.hidden && !menu.disabled){window.__pace.paused=true;menu.click();return;}
        const result=doc.querySelector('#hand-result'),skip=doc.querySelector('.hand-result-skip');
        // Hand 1's result: freeze the table clock (the strip stays up) and pause,
        // so the host iframe can be measured with a real held result.
        if(window.__pace.paused && !window.__pace.resultPaused && result?.dataset.handNo==='1' && !result.hidden && !menu.disabled){
          const w=doc.defaultView,t=w.Date.now();w.__realNow=w.Date.now;w.Date.now=()=>t;window.__pace.resultPaused=true;menu.click();return;}
        if(result?.dataset.handNo==='2' && !result.hidden && skip && !skip.hidden && !skip.disabled){window.__pace.skipClicked=true;skip.click();}
        const button=['#btn-check','#btn-call','#btn-fold'].map(id=>doc.querySelector(id)).find(node=>node&&!node.disabled&&!node.hidden);
        if(button)button.click();
      },30);
    })()`);
    const holds=new Map(),advances=new Map();let lastHand=0;
    const paceWatch=setInterval(()=>{
      try {
        const snap=JSON.parse(fs.readFileSync(path.join(app.manager.current.sessionDir,'ui-snapshot.json')));
        if(snap.resultHold&&!holds.has(snap.resultHold.handNo))holds.set(snap.resultHold.handNo,snap.resultHold);
        const hand=readEngine().handNo;
        if(hand>lastHand){advances.set(hand,Date.now());lastHand=hand;}
      } catch {}
    },20);
    try {
      await click('#start');await state('paused');
      const pausedState=hashTree(app.manager.current.sessionDir);
      await new Promise(resolve=>setTimeout(resolve,500));assert.equal(hashTree(app.manager.current.sessionDir),pausedState);
      check('pause-during-ai-interval');
      await click('#resume');
      await wait(() => evaluate('window.__pace.resultPaused===true'), 60000);
      await state('paused');
      await measureEmbed("paused-result", true);
      await evaluate("(()=>{const w=document.querySelector('#table').contentWindow;if(w.__realNow){w.Date.now=w.__realNow;delete w.__realNow;}return true})()");
      assert.deepEqual(embedStates, ["turn-1280x800", "turn-390x667", "paused-1280x800", "paused-390x667", "paused-result-1280x800", "paused-result-390x667"]);
      await click('#resume');
      // Four paced hands plus finalization can exceed the ordinary UI wait on CI.
      await state('completed', 60000);
      assert.ok(holds.has(1)&&advances.has(2));
      assert.ok(advances.get(2)>=Date.parse(holds.get(1).until),'next hand preceded server hold deadline');
      check('hand-result-hold-respected');
      assert.equal(await evaluate('window.__pace.skipClicked'),true);
      assert.ok(holds.has(2)&&advances.has(3));
      assert.ok(advances.get(3)<Date.parse(holds.get(2).until),'skip did not shorten the active wait');
      check('skip-advances');
    } finally {clearInterval(paceWatch);await evaluate('clearInterval(window.__paceDriver)');}

  } catch (error) {
    failure = error;
    try {
      fs.writeFileSync(
        path.join(outDir, "failure-ui.json"),
        JSON.stringify(
          await evaluate(
            "({debug:window.lobbyDebug,button:document.querySelector('#start').outerHTML,dialogs:[...document.querySelectorAll('dialog')].map(d=>({id:d.id,open:d.open})),error:document.querySelector('#error').textContent,form:[...document.querySelector('form').elements].map(e=>({name:e.name,value:e.value,valid:e.validity?.valid})),status:document.querySelector('#status').textContent})",
          ),
          null,
          2,
        ),
      );
      await browser(["screenshot", path.join(outDir, "failure.png")]);
    } catch {}
  } finally {
    const cleanup = await cleanupJourney({ failure, steps: [
      () => browser(['close']),
      () => outdatedServer && new Promise(resolve => outdatedServer.close(resolve)),
      () => app?.close(),
      async () => { const study = await inspectStudyService(root);
        if (study.status === 'running') await stopStudyService(root, { expectedInstanceId: study.instanceId }); },
      () => { assert.equal(hashTree(userStore), before); checks.push('real-user-store-unchanged'); },
      () => workspace.close(),
    ] });
    failure = cleanup.failure;
    if (!cleanup.errors.length) checks.push('owned-cleanup');
    try { finishJourney({ required: requiredJourneyChecks, recorded: checks, failure }); }
    catch (error) { failure = error; }
    const result = {
      schemaVersion: 1,
      pass: !failure && requiredJourneyChecks.every((x) => checks.includes(x)),
      node: process.version,
      browser: "agent-browser@0.36.0",
      checks,
      pending: requiredJourneyChecks.filter((x) => !checks.includes(x)),
      error: failure?.message,
      cleanupErrors: cleanup.errors.map(error => error.message),
    };
    fs.writeFileSync(
      path.join(outDir, "result.json"),
      JSON.stringify(result, null, 2),
    );
  }
  finishJourney({ required: requiredJourneyChecks, recorded: checks, failure });
}
if (
  !process.env.NODE_TEST_CONTEXT &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (!selfTestJourney(requiredJourneyChecks)) {
    const i = process.argv.lastIndexOf("--out-dir");
    if (i < 0) throw new Error("--out-dir required");
    await runLobbyJourney(path.resolve(process.argv[i + 1]));
    console.log("Lobby browser journey PASS");
  }
}
