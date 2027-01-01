import { finishJourney, selfTestJourney, cleanupJourney, EMBED_FIT_SCRIPT, assertEmbedFit } from './journey-exit.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startAppService } from "../../tools/app-service.js";
import { shareText } from "../../server/public/final-summary.js";
import { standingsOf } from "../../shared/tournament-equity.js";
import { legalFor } from "../../engine/hand.js";
import { CLOSED_DECISION_NOTICES, DOCK_SCRIPT, HOST_TURN_OPEN, NOTICE_SCRIPT, NOTICE_SETTLED, damageEngineState, dockOf, openStreamGate, pollResumedTurn, resumePollScript } from "./lobby-engine-fault.mjs";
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
  "resumed-turn-action-dock",
  "closed-decision-notice-connected",
  "lobby-header-connection",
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
  "tournament-ante-payouts-setup",
  "tournament-hud-prizes",
  "tournament-final-prizes",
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
  let app, outdatedServer, gate;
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
          }
        }
        await new Promise((r)=>setTimeout(r,100));
      }
      // Best effort: the wrapper only counts POSTs and passes every call through, so a table
      // that keeps it changes nothing for the later steps.
      await evaluate("document.querySelector('#table').contentWindow.__faultRestore?.()").catch(()=>{});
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
    // A press the app server refused while the loop was down (a relay fault's recovery read can
    // find the damage before the fold arrives) leaves the restored decision holding the host's
    // fold as an intent the relay never received: the table offers only its retry and fold stays
    // disabled. The poll presses that retry, so the fold reaches the resumed loop and the host's
    // next decision opens; it takes a decision as open only on a connected table that does not
    // show a closed-decision notice (STALE_DECISION, DECISION_CLOSED), and presses no retry past
    // its deadline (lobby-engine-fault.mjs, #383). As in
    // the fault loop, an evaluation that fails is recorded and polling goes on, since this loop
    // issues evaluations the step before #367 did not.
    await pollResumedTurn({evaluate,describe:()=>app.manager.snapshot().state});
    assert.equal(app.manager.snapshot().gameId,beforeFault.gameId);
    assert.equal(await evaluate("document.querySelector('#table').contentDocument===window.__recoveryDocument && !document.querySelector('#game').hidden"),true);
    check('host-iframe-survives-error-resume');
    // #397: the resumed decision's dock is there to use: the buttons the engine's decision allows, each shown
    // with a size and met by a click at its middle, with no retry and no notice beside them. The loop waits on
    // the host, so the engine's file is at rest.
    const resumedLegal=legalFor(readEngine());
    assert.equal(resumedLegal.toAct,'user');
    let dock=null;
    await wait(async()=>{dock=JSON.parse(await evaluate(DOCK_SCRIPT));return JSON.stringify(dock)===JSON.stringify(dockOf(resumedLegal));})
      .catch(()=>assert.deepEqual(dock,dockOf(resumedLegal),'the resumed decision\'s dock'));
    check('resumed-turn-action-dock');

    // #397: a connected table that shows a closed decision's notice. A second tab comes through a gate of this
    // process that hands the event stream over a record at a time (lobby-engine-fault.mjs openStreamGate). The
    // gate holds what follows the decision on screen, another client of the host's folds that decision, and the
    // tab's own Fold then meets a relay past it. The poll after resume must not take that table for an open
    // decision (#383 path 3).
    const game=app.manager.snapshot(),hostHeaders={authorization:`Bearer ${app.token}`,'x-game-epoch':game.gameEpoch};
    const hostApi=async(endpoint,init={})=>{
      const response=await fetch(`${app.origin}/api/game/${game.gameId}/${endpoint}`,{...init,headers:{...hostHeaders,...(init.body?{'content-type':'application/json'}:{})}});
      return {status:response.status,body:await response.json()};
    };
    gate=await openStreamGate(app.origin);
    await browser(["tab","new",`${gate.origin}/#token=${app.token}`]);
    const seen=()=>evaluate(resumePollScript(0));
    await wait(async()=>(await seen())==='open',60000);
    const openDecision=(await hostApi('snapshot')).body.view.legal.decisionId;
    gate.hold();
    assert.deepEqual(await hostApi('action',{method:'POST',body:JSON.stringify({decisionId:openDecision,requestId:randomUUID(),action:'fold'})}),{status:200,body:{ok:true}});
    // The loop applies it and goes on to the host's next decision, whose frame the gate holds last.
    const decisionOf=({data})=>data?.view?data.view.legal?.decisionId??null:undefined;
    const next=()=>gate.held().findIndex((record)=>typeof decisionOf(record)==='string'&&decisionOf(record)!==openDecision);
    await wait(()=>next()>=0,60000);
    assert.equal(await seen(),'open','the tab has heard of nothing since its decision opened');
    // The tab's own Fold (twice where a check is free: the first press only arms it), with the action POSTs of
    // the table counted from here on.
    const POSTS="JSON.stringify(document.querySelector('#table').contentWindow.__closedPosts)";
    await evaluate(`(()=>{const w=document.querySelector('#table').contentWindow,posts=w.__closedPosts=[],original=w.fetch;w.fetch=function(url,options){if(options?.method==='POST'&&/\\/action$/.test(String(url)))posts.push(JSON.parse(options.body).action);return original.apply(this,arguments);};
      const fold=w.document.querySelector('#btn-fold');fold.click();if(fold.classList.contains('is-armed'))fold.click();})()`);
    let observed=null;
    await wait(async()=>String(observed=await seen()).startsWith('waiting: notice')).catch(()=>{});
    assert.ok(CLOSED_DECISION_NOTICES.some((notice)=>observed===`waiting: notice ${notice}`),`the tab is connected and says that its decision has closed: ${observed}`);
    // And the host sees it, in these words.
    const noticeStarted=Date.now();
    await wait(()=>evaluate(NOTICE_SETTLED));
    const notice=JSON.parse(await evaluate(NOTICE_SCRIPT));
    assert.ok(['차례가 바뀌었습니다. 현재 화면을 확인하세요.','이 차례는 이미 끝났습니다. 다음 차례를 기다려 주세요.'].includes(notice?.text)&&observed===`waiting: notice ${notice.text}`,`the notice's words: ${JSON.stringify(notice)}`);
    assert.deepEqual({hidden:notice.hidden,styled:notice.styled,inFrame:notice.inFrame,frameInPage:notice.frameInPage,painted:notice.painted},{hidden:false,styled:true,inFrame:true,frameInPage:true,painted:true},`the notice is there to see: ${JSON.stringify(notice)}`);
    // Its words stand out from what is behind them by 4.5:1, WCAG's floor for small text.
    assert.ok(notice.contrast>=4.5,`the notice's words can be read: ${JSON.stringify(notice)}`);
    // The ratio is of colours: behind the words the one background image is the stage's faint glow, one radial gradient.
    assert.equal(notice.images.length,1,`no picture lies between the words and their colours: ${JSON.stringify(notice)}`);
    assert.match(notice.images[0],/^stage radial-gradient\((?:[^()]|\([^()]*\))*\)$/,'the stage carries its glow and nothing over it');
    const pictured=JSON.parse(await evaluate(`(()=>{const n=document.querySelector('#table').contentDocument.getElementById('action-notice');n.style.backgroundImage='linear-gradient(currentColor, currentColor)';try{return ${NOTICE_SCRIPT};}finally{n.style.backgroundImage='';}})()`));
    assert.deepEqual(pictured.images.map((image)=>image.split(' ')[0]),['action-notice','stage'],`a picture behind the words is told: ${JSON.stringify(pictured)}`);
    // The probe tells words drawn in no colour from words that can be read: for one evaluation, they cannot.
    for(const property of ['color','-webkit-text-fill-color']){
      const unseen=JSON.parse(await evaluate(`(()=>{const n=document.querySelector('#table').contentDocument.getElementById('action-notice');n.style.transition='none';n.style.setProperty('${property}','transparent');try{return ${NOTICE_SCRIPT};}finally{n.style.removeProperty('${property}');n.style.transition='';}})()`));
      assert.deepEqual([unseen.text,unseen.styled,unseen.painted,unseen.contrast<4.5],[notice.text,true,true,true],`words in no ${property} cannot be read: ${JSON.stringify(unseen)}`);
    }
    console.log(`closed-decision notice checks: ${Date.now()-noticeStarted} ms`);
    // The probe tells a notice clipped away from one painted: clipped for one evaluation, it is not painted.
    const clipped=JSON.parse(await evaluate(`(()=>{const n=document.querySelector('#table').contentDocument.getElementById('action-notice');n.style.clipPath='inset(50%)';try{return ${NOTICE_SCRIPT};}finally{n.style.clipPath='';}})()`));
    assert.deepEqual([clipped.text,clipped.styled,clipped.inFrame,clipped.painted],[notice.text,true,true,false],`a clipped notice is not painted: ${JSON.stringify(clipped)}`);
    // Its buttons look open, and none of them sends anything more.
    await evaluate("(()=>{const d=document.querySelector('#table').contentDocument;for(const id of ['btn-fold','btn-fold','btn-check','btn-call']){const n=d.getElementById(id);if(!n.hidden)n.click();}})()");
    assert.deepEqual(JSON.parse(await evaluate(POSTS)),['fold'],'a press on the closed decision sends nothing');
    assert.equal(await seen(),observed);
    await browser(["screenshot",path.join(outDir,'closed-decision-notice.png')]);
    // The relay wrote a 'hint-clear' when it took the other client's fold: the page reads again on it, and the next
    // decision opens without the notice. A publication of the loop's that came before it (a coach's note, say) is
    // let through first, and leaves the decision closed. The frames held behind the hint change nothing.
    for(let record=gate.release();record?.kind!=='hint-clear';record=gate.release()){
      assert.ok(record,'the gate holds the relay\'s hint-clear');
      assert.equal(typeof decisionOf(record)==='string'&&decisionOf(record)!==openDecision,false,'no frame of the next decision comes before the hint-clear');
      await wait(async()=>String(await seen()).startsWith('waiting: notice')).catch(()=>{});
      assert.equal(await seen(),observed,'a record before the hint-clear leaves the decision closed');
    }
    await wait(async()=>(await seen())==='open');
    assert.deepEqual(JSON.parse(await evaluate(DOCK_SCRIPT)),dockOf(legalFor(readEngine())),'the next decision\'s dock');
    while(gate.release());
    assert.equal(await seen(),'open');
    // #479: the lobby around that table says when the table's stream is gone, and no longer once it is back, also
    // after it has painted its header again from its own read of the app (server/public/lobby.js paintShell).
    const headerStarted=Date.now();
    // The reads of the app by the order asked, each marked once its body is read: the lobby paints what it decoded
    // before anything else runs, and drops only a read that a later one overtook.
    await evaluate("(()=>{const app=window.__app={asked:0,read:0};const original=window.fetch;window.fetch=async function(url,options){if(String(url)!=='/api/app')return original.apply(this,arguments);const order=++app.asked;const response=await original.apply(this,arguments);const json=response.json.bind(response);response.json=async()=>{const body=await json();app.read=Math.max(app.read,order);return body;};return response;};})()");
    // A read asked for from here on, and not overtaken by a later one, is one the lobby takes and paints.
    const lobbyPainted=async()=>{const from=await evaluate("window.__app.asked");await wait(async()=>await evaluate("window.__app.read")>from);};
    const said=()=>evaluate("document.querySelector('#shell-context .shell-conn')?.textContent??''");
    await lobbyPainted();
    assert.equal(await said(),'','connected, the header says nothing of the connection');
    gate.cut();
    await wait(()=>evaluate("/연결 재연결 중/.test(document.querySelector('#shell-context')?.textContent??'')"));
    // Every painting of the header while the stream is gone, by the table's report or by the lobby's own, says so.
    await evaluate("(()=>{const node=document.querySelector('#shell-context');window.__said=[];window.__saidWatch=new MutationObserver(()=>window.__said.push(node.querySelector('.shell-conn')?.textContent??''));window.__saidWatch.observe(node,{childList:true,subtree:true});})()");
    await lobbyPainted();
    const painted=await evaluate("(window.__saidWatch.disconnect(),window.__said)");
    assert.ok(painted.length>0&&painted.every((words)=>words==='재연결 중'),`while the stream is gone the header goes on saying so: ${JSON.stringify(painted)}`);
    gate.mend();
    await wait(()=>evaluate("document.querySelector('#table').contentDocument.getElementById('conn-text').textContent==='연결됨'"),60000);
    await wait(async()=>!(await said()));
    await lobbyPainted();
    assert.equal(await said(),'','back, the warning stays away after the lobby has painted its header again');
    console.log(`lost-connection header checks: ${Date.now()-headerStarted} ms`);
    check('lobby-header-connection');
    await browser(["tab","close"]);await browser(["tab","t1"]);
    await gate.close();gate=null;
    await wait(()=>evaluate(HOST_TURN_OPEN));
    check('closed-decision-notice-connected');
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
    // The server plays before the page hears of it: the menu closes with the page's next answer.
    await wait(() => evaluate("!document.querySelector('#pause-dialog').open"));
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
    // Issue 406: the ante and the payout structure are chosen in the tournament details. A list
    // that does not add up is refused at its field, and nothing starts.
    const detailsOpen = await evaluate("document.querySelector('.lobby-details').open");
    await evaluate("document.querySelector('.lobby-details').open = true");
    assert.deepEqual(JSON.parse(await evaluate("JSON.stringify(['ante','payouts'].map((name)=>document.querySelector('[name='+name+']').value))")), ["bb", "winner-take-all"]);
    // (#498: a new tournament starts with the big-blind ante of the whole blind; switched off and on again, another size is chosen here.)
    assert.equal(await evaluate("document.querySelector('[name=anteBbPercent]').value"), "100");
    await browser(["select", "[name=ante]", "off"]);
    await wait(() => evaluate("document.querySelector('#ante-percent-field').hidden && / · 앤티 없음/.test(document.querySelector('#setup-summary').textContent)"));
    await browser(["select", "[name=ante]", "bb"]);
    await browser(["fill", "[name=anteBbPercent]", "50"]);
    await browser(["select", "[name=payouts]", "custom"]);
    await browser(["fill", "[name=payoutShares]", "50, 30"]);
    await click("#start");
    await wait(() => evaluate("document.activeElement?.name==='payoutShares' && document.activeElement.getAttribute('aria-invalid')==='true'"));
    assert.equal(app.manager.snapshot().state, "paused");
    await browser(["screenshot", path.join(outDir, "tournament-payouts-refused.png")]);
    // On a phone the summary stays at the bottom. At its tallest, with the refusal and the way
    // back to the pause menu, the last setting can still be brought clear of it, also on a low screen.
    const roomButton = async () => JSON.parse(await evaluate("(()=>{const button=document.querySelector('#room-open'),box=(button.scrollIntoView({block:'center'}),button.getBoundingClientRect());return JSON.stringify({back:!document.querySelector('#back').hidden,refused:document.querySelector('#setup-summary').textContent.includes('상금 구조를 확인하세요'),reached:[box.top+2,box.bottom-2].every((y)=>button.contains(document.elementFromPoint(box.left+box.width/2,y)))});})()"));
    for (const [width, height] of [[360, 300], [390, 844]]) {
      await browser(["set", "viewport", String(width), String(height)]);
      assert.deepEqual(await roomButton(), { back: true, refused: true, reached: true }, `${width}x${height}`);
    }
    await browser(["screenshot", path.join(outDir, "tournament-refused-phone.png")]);
    await browser(["select", "[name=payouts]", "mtt-ft-9"]);
    await wait(() => evaluate("/ · BB 앤티 50% · 상금 파이널 테이블 9자리/.test(document.querySelector('#setup-summary').textContent)"));
    assert.deepEqual(JSON.parse(await evaluate("JSON.stringify([...document.querySelectorAll('#tournament-fields select, #tournament-fields input')].filter((n)=>n.getClientRects().length).map((n)=>({name:n.name,h:Math.round(n.getBoundingClientRect().height)})).filter((t)=>t.h<44))")), [], "the tournament controls are 44px targets on a phone");
    assert.ok(await evaluate("document.documentElement.scrollWidth<=390"), "a long setup line does not widen the page");
    await evaluate("document.querySelector('[name=payouts]').scrollIntoView({block:'center'})");
    await browser(["screenshot", path.join(outDir, "tournament-setup-phone.png")]);
    await browser(["set", "viewport", "1280", "900"]);
    await evaluate(`document.querySelector('.lobby-details').open = ${JSON.stringify(detailsOpen)}`);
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
    const configured = readEngine().config;
    assert.deepEqual(configured.ante, { format: "bb", bbPercent: 50 });
    assert.equal(configured.payouts.presetId, "mtt-ft-9");
    assert.deepEqual(readEngine().placements, []);
    await wait(() => evaluate("/앤티 25/.test(document.querySelector('#shell-context')?.textContent ?? '')"));
    check("tournament-ante-payouts-setup");
    // Each seat's chips and prize equity, by the stacks the hand started with. The host's turn
    // holds the hand still. It is the first hand, with nine equal stacks, unless the AIs all
    // folded to the host's big blind.
    await wait(() => evaluate(HOST_TURN_OPEN), 60000);
    const standing = standingsOf(readEngine()).seats.map((seat) => `칩 ${shareText(seat.chipShare, 1)} · 지분 ${shareText(seat.equity, 1)}`);
    if (readEngine().handNo === 1) assert.deepEqual(standing, Array(9).fill("칩 11.1% · 지분 11.1%"));
    const prizes = "JSON.stringify([...(document.querySelector('#table').contentDocument?.querySelectorAll('#participants-list .participant-prize') ?? [])].map((cell)=>cell.textContent))";
    await wait(async () => await evaluate(prizes) === JSON.stringify(standing), 30000).catch(() => {});
    assert.deepEqual(JSON.parse(await evaluate(prizes)), standing);
    assert.match(await evaluate("document.querySelector('#table').contentDocument.querySelector('#participants-list caption').textContent"), /지분은 핸드 시작 스택 기준 ICM 추정/);
    await evaluate("document.querySelector('#table').contentDocument.querySelector('#tab-participants').click()");
    // The prize column leaves the stacks narrow, and a number is never cut in two.
    assert.equal(Number(await evaluate("document.querySelector('#table').contentDocument.querySelectorAll('#participants-list .amount-pair').length")), 9);
    assert.deepEqual(JSON.parse(await evaluate("(()=>{const d=document.querySelector('#table').contentDocument;return JSON.stringify([...d.querySelectorAll('#participants-list .amount-pair span')].filter((node)=>{const range=d.createRange();range.selectNodeContents(node);return new Set([...range.getClientRects()].map((rect)=>Math.round(rect.top))).size!==1;}).map((node)=>node.textContent));})()")), []);
    await browser(["screenshot", path.join(outDir, "tournament-participants.png")]);
    check("tournament-hud-prizes");
    // On a phone the header stays one line high, as the table takes the rest of the screen: at a
    // late level it scrolls sideways to every label with its value, and a lost connection shows
    // wherever the line was scrolled to. A copy of the header is painted, as this game stays at its first level.
    await browser(["set", "viewport", "360", "800"]);
    assert.deepEqual(JSON.parse(await evaluate(`(async()=>{
      const {paintShellContext}=await import('/shell-context.js');
      const live=document.querySelector('#shell-context'),copy=live.cloneNode(false);copy.removeAttribute('id');live.after(copy);
      const paint=(context)=>{paintShellContext(copy,{handNo:88,handLimit:null,levelSecondsLeft:95,levelLeft:null,sessionNet:null,gameOver:false,...context});return copy.getBoundingClientRect();};
      const seen=(item)=>{const box=item.getBoundingClientRect();return [box.left+2,(box.left+box.right)/2,box.right-2].every((x)=>item.contains(document.elementFromPoint(x,(box.top+box.bottom)/2)));};
      const height=paint({blinds:[25,50],level:1,conn:'on'}).height;
      const late=paint({blinds:[3200,6400],level:8,ante:6400,conn:'retry'}).height;
      const first=[...copy.children].filter(seen).map((item)=>item.textContent);
      const steps=Array.from({length:Math.ceil(copy.scrollWidth/20)+1},(_,step)=>step*20);
      const reached=[...copy.children].map((item)=>steps.some((left)=>{copy.scrollLeft=left;return seen(item);})?item.textContent:null);
      const large={blinds:[1000000,2000000],level:1,ante:2000000};paint({...large,conn:'on'});copy.scrollLeft=copy.scrollWidth;
      // A script can scroll a line whose overflow is hidden; a person cannot.
      const scrolled=copy.scrollLeft>0&&getComputedStyle(copy).overflowX==='auto';paint({...large,conn:'retry'});
      const kept=seen([...copy.children].find((item)=>item.textContent==='연결 재연결 중'));
      copy.remove();return JSON.stringify({oneLine:late===height,connection:first.includes('연결 재연결 중'),reached,scrolled,kept});
    })()`)), { oneLine: true, connection: true, scrolled: true, kept: true, reached: ['핸드 88', '레벨 8 · 3,200/6,400', '앤티 6,400', '다음 레벨 1:35', '연결 재연결 중'] });
    await browser(["screenshot", path.join(outDir, "tournament-header-phone.png")]);
    // On a wide but low screen the line stands beside the buttons. With the largest blinds every
    // label and button shows whole, also beside the most that header can hold (a notice, a slow AI
    // and its button).
    await browser(["set", "viewport", "768", "380"]);
    assert.deepEqual(JSON.parse(await evaluate(`(async()=>{
      const {paintShellContext}=await import('/shell-context.js');
      const $=(id)=>document.getElementById(id),live=$('shell-context'),labels=[...live.childNodes];
      const ids=['shell-context','notices','notices-title','status','interrupt-decision'],before=ids.map((id)=>[$(id).hidden,$(id).textContent]);
      paintShellContext(live,{handNo:88,handLimit:null,blinds:[4000000000000000,8000000000000000],level:1,ante:8000000000000000,levelSecondsLeft:95,levelLeft:null,sessionNet:null,gameOver:false,conn:'retry'});
      window.scrollTo(0,0);
      const whole=(node)=>{const range=document.createRange();range.selectNodeContents(node);return [...range.getClientRects()].filter((box)=>box.width>1).every((box)=>[box.left+2,(box.left+box.right)/2,box.right-2].every((x)=>node.contains(document.elementFromPoint(x,(box.top+box.bottom)/2))));};
      const parts=()=>[...live.children,$('status'),...document.querySelectorAll('.app-header > .ui-btn')].filter((node)=>node.getClientRects().length);
      const hidden=()=>parts().filter((node)=>!whole(node)).map((node)=>node.textContent);
      const plain=hidden();
      for(const id of ['notices','interrupt-decision'])$(id).hidden=false;
      $('notices-title').textContent='확인이 필요한 알림';$('status').textContent='AI가 계속 생각하고 있습니다';
      const count=parts().length,crowded=hidden();
      ids.forEach((id,index)=>{$(id).hidden=before[index][0];});
      for(const id of ['notices-title','status'])$(id).textContent=before[ids.indexOf(id)][1];
      live.replaceChildren(...labels);
      return JSON.stringify({count,plain,crowded});
    })()`)), { count: 9, plain: [], crowded: [] });
    await browser(["set", "viewport", "1280", "900"]);
    // Finish a hand: an aborted game's equities are the last finished hand's.
    await wait(async () => {
      await evaluate("(()=>{const b=document.querySelector('#table').contentDocument?.querySelector('#btn-fold');if(b&&!b.disabled&&!b.closest('[hidden]'))b.click();})()");
      return readEngine().lastHand?.handNo >= 1 && readEngine().hand !== null;
    }, 60000);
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
    // Stopped early: a seat still in has no place, and the host sees what its stack was worth.
    const finalRows = "JSON.stringify([...document.querySelector('#table').contentDocument.querySelectorAll('.final-ranking tr')].map((row)=>[row.cells[0].textContent,row.cells[row.cells.length-1].textContent]))";
    await wait(async () => /^지분 /.test(JSON.parse(await evaluate(finalRows))[1]?.[1] ?? ""), 30000);
    const [finalHead, ...finalPlayers] = JSON.parse(await evaluate(finalRows));
    assert.deepEqual(finalHead, ["순위", "상금"]);
    assert.equal(finalPlayers.length, 9);
    const placed = readEngine().placements.length;
    finalPlayers.forEach(([rank, prize], index) => {
      if (index < 9 - placed) assert.match(`${rank} ${prize}`, /^미확정 지분 \d+(\.\d)?%$/);
      else assert.match(`${rank} ${prize}`, /^\d(–\d)? \d+(\.\d+)?%$/);
    });
    assert.match(await evaluate("document.querySelector('#table').contentDocument.querySelector('.final-payouts').textContent"), /^상금 구조 .*% · 지분은 마지막으로 끝난 핸드의 스택 기준 ICM 추정$/);
    await browser(["screenshot", path.join(outDir, "tournament-final.png")]);
    check("tournament-final-prizes");
    // On a low screen the finished game's buttons stand below the table: none covers it (an open
    // room's row above the table included), and a person can scroll to each.
    await browser(["set", "viewport", "768", "380"]);
    assert.deepEqual(JSON.parse(await evaluate(`(async()=>{
      const {paintShellContext}=await import('/shell-context.js');
      const $=(id)=>document.getElementById(id),live=$('shell-context'),labels=[...live.childNodes],hidden=[live.hidden,$('live-observers').hidden];
      paintShellContext(live,{handNo:88,handLimit:null,blinds:[4000000000000000,8000000000000000],level:1,ante:8000000000000000,levelSecondsLeft:null,levelLeft:null,sessionNet:null,gameOver:true,conn:'on'});
      $('live-observers').hidden=false;
      const buttons=[...document.querySelectorAll('#result button')].filter((node)=>node.getClientRects().length);
      const covered=Math.max(0,Math.round($('table').getBoundingClientRect().bottom-$('result').getBoundingClientRect().top));
      // A script can scroll a page whose overflow is hidden; a person cannot.
      if(getComputedStyle(document.body).overflowY!=='hidden')window.scrollTo(0,document.scrollingElement.scrollHeight);
      const reached=buttons.filter((node)=>{const box=node.getBoundingClientRect();return node.contains(document.elementFromPoint((box.left+box.right)/2,(box.top+box.bottom)/2));}).map((node)=>node.id);
      window.scrollTo(0,0);live.replaceChildren(...labels);live.hidden=hidden[0];$('live-observers').hidden=hidden[1];
      return JSON.stringify({covered,reached});
    })()`)), { covered: 0, reached: ["review", "result-restart", "result-modes"] });
    await browser(["set", "viewport", "1280", "900"]);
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
      () => gate?.close(),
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
