// #383 sweep: paths 1 and 3 from the fold to the next decision, through the outage and the resume,
// against a model of the relay. The rows of test/table-ux.test.js are named cases; this sweep explores
// states. That test runs it, one worker thread per path.
//
// Scope. This sweep explores every state reachable with the event alphabet and bounds below, and every
// event enabled in each state, and nothing beyond them. Orderings that reach a state already explored
// continue as one. The dedup key is the controller's observable state (phase, whether it holds the
// fold's request or none, decision, canRetry, disabled, the notice and the error code) and the request it
// keeps in session storage, the view on screen, the relay's world, the sends
// still unsettled, the read still pending with what it may yet answer, the stream's queue, and the
// counters that bound what may still happen. The outage's history is dropped from it once the outage
// ends, and so are the retries already answered and settled (their number is checked along each
// ordering). So it checks every reachable state and transition, not every path between them. Each
// ordering is replayed from the start, or continues in its parent's world when that world is still live
// and the parent's checks left its dedup key as it was (the explore loop). There is
// no depth cut: the bounds make the graph finite, and more than 150,000 transitions fails the test
// instead of truncating it. Events outside the alphabet are not covered: a second outage after the
// resume, a retry the network cuts after the relay is back, the stream failing after connect() (the
// transport's watchdog aborting while connect()'s read is pending), another tab, other actions, other
// human seats (the lobby game's other seats are AI). test/action-controller-disconnect.test.js (#396)
// pins the first five on the controller itself, and test/fold-resume-sweep-depth.test.js runs this sweep
// with the depth the time bound below leaves out.
//
// Time bound. One test file must finish within 10 s on Windows CI. There, at 07133f7, this sweep took
// 8.8 s on Node 22 (path 1, 51,098 transitions, 8.1 s; path 3, 67,839, 8.6 s; each path runs in its own
// worker), about five times a local run, and 6.0 s on Node 20; the file took 9 s. So MORE and the
// resume's D are not combined in one ordering, nor the controller's 8 s deadline at resume
// (R<i>:timeout, a read's; S:timeout and Y:timeout, a retry's) with either of them, and MORE and a
// resume read's timeout run in path 1 only. The sweep takes 44,170 transitions in path 1 and 57,227 in
// path 3 (#396; 44,320 and 56,527 before a read started beside a stale one); with each of these it
// takes (the DEPTH_FLAGS flag that turns it on):
//   - MORE with the resume's D (moreWithResumeD): path 1, 54,427;
//   - a timeout with MORE (timeoutWithMore): path 1, 86,091;
//   - a timeout with the resume's D (timeoutWithResumeD): path 1, 71,668; path 3, 60,668;
//   - MORE in path 3 (moreInPath3): 78,811;
//   - a resume read's timeout in path 3 (readTimeoutInPath3): 71,136.
// test/fold-resume-sweep-depth.test.js runs each of them, in a file of its own.
//
// The model. The relay's world is up or down; its open decision: D0 (the fold's), GAP then GAP2 (none
// for the host: the hand going on without it, the hand's end, the next hand before the host is to act)
// or NEXT (the host's next decision); the fold's receipt; and the action gate, paused in the recovery
// until the manager resumes play (its action-status then says paused). Each rule names the code it follows, where
// it is applied below. GAP and GAP2 are two of those publications in turn (revisions 2 and 3), so a
// read's snapshot of the first, settling after the table has the second, fails STALE_SNAPSHOT within the
// interval (action-controller.js reconcile). More of them repeat that pattern: observe() of a view with
// the decision unchanged moves only the view and its revision (action-controller.js observe), and
// reconcile compares revisions only.
//
// Alphabet. Stage 1, the outage, lasts until every POST of the outage is answered and settled and the
// stream has failed at least once:
//   A:<answer>  the first POST's answer. Path 1: GAME_PAUSED. Path 3: 200 ok, a cut connection, an
//               empty body, APP_UNAVAILABLE, and after a disconnect the 8 s TIMEOUT.
//   X           path 3: the loop failing, once: its relay closes, then the manager clears the session
//               and reports error (path 1's loop is down before the fold). From then the app server
//               answers a POST GAME_PAUSED and a read 503 SESSION_UNAVAILABLE without reaching a relay.
//               X folds the two into one step; a GET or a POST reaching the app between them is refused
//               before forwarding, 503 RELAY_UNAVAILABLE (R<i>:stopping, S:refused).
//   P           the journey's drive pressing the retry the table offers (FOLD_DRIVE), each time it is
//               offered until a GAME_PAUSED answer has arrived, and once more after it
//   S:<answer>  that press's POST met: path 1 GAME_PAUSED; path 3, pressed before X, the first POST's
//               answers (200 ok only before X), the 503, and after X GAME_PAUSED; pressed after X,
//               GAME_PAUSED, or the 503 between the loop's failure and the session's clearing (see X)
//   Y           that answer arriving
//   H           path 3: a hint-clear's read before the first disconnect, once for each hint-clear the
//               relay emitted: on accepting the fold, and on each 200 ok to a press
//   Q           the 2.5 s poll's read, in a phase app.js's poll reads again in (taken from that line
//               of app.js), before the first disconnect
//   D           the stream failing, once the relay has closed (after X); a second time only while a POST
//               or a read is pending
// Stage 2, the resume:
//   UP          the resumed relay listening, once every read from the outage has settled, with the
//               recovery's action gate paused; UP:accepted (path 3) the same with the fold's receipt still
//               accepted, no poll having taken it before X: the manager exposes the new relay
//               (session-manager.js:593) before the pause barrier drains the receipt (DELIVER). Only in
//               an ordering where no outage read reached the relay and reported the receipt (delivered)
//   PLAY        the manager resuming play (the gate opens; the journey's state('playing')): path 1 any
//               time after UP, path 3 only after APPLY (the paused loop drains the receipt the relay
//               holds before it parks)
//   D           a reconnect attempt failing before connect(), once, in an ordering with no MORE and no
//               timeout (the time bound above): before OPEN (the relay not yet back), or after it (the app server
//               refusing onopen's snapshot read; the stream then opens again)
//   OPEN        the stream reopening: onopen starts its snapshot read (app.js getSnapshot, which also
//               reads the action status before it returns); views published from here on are queued.
//               The relay's attach also replays the publications committed before OPEN that the table
//               has not had (server/server.js sendCommitted); this queue leaves that backlog out, so a
//               view committed before OPEN reaches the table here only through a read. `#383 app
//               orders` (test/lobby-engine-fault.test.js) runs that replay through app.js and
//               app-transport.js.
//   C:<view>    connect() on the view that read returned: the relay's view at some moment since OPEN.
//               The table is booted when the read connect() starts has settled; only then does it read
//               the stream or poll.
//   P           the journey's resume poll pressing the retry the table offers, after PLAY, each time it
//               is offered
//   S:<answer>  the relay meeting that retry: 200 ok on D0 (the relay then holds the receipt, and the
//               stream, if reopened, queues a hint-clear); STALE_DECISION on GAP and NEXT. Or the app
//               server's 503 RELAY_UNAVAILABLE before the relay. Or the controller's 8 s TIMEOUT while
//               the app still proves the new relay, which then does not forward it.
//   Y           that answer arriving; Y:timeout (after S:ok) the controller's 8 s deadline passing before
//               it, the relay having accepted the retry
//   DELIVER     path 1: the resumed loop taking the accepted retry; path 3 after UP:accepted: the
//               resumed loop draining the accepted fold in the recovery's pause (game-loop.js
//               pauseBarrier, :8289)
//   APPLY       the resumed loop applying the delivered fold (path 3: in the recovery's pause): GAP
//   MORE        path 1: another publication with no host decision (GAP to GAP2), once, after PLAY, in
//               an ordering with no D of the resume and no timeout (the time bound above)
//   TURN        the host's next decision opening (from GAP or GAP2), after PLAY
//   O           the stream delivering the next item queued since it reopened, once booted: a view (the
//               table renders it, and the controller observes it, only if newer than the view on
//               screen), or a hint-clear (a read only if the view on screen is D0's). The view on screen
//               is the one app.js rendered last, which connect() does not change.
//   Q           the 2.5 s poll's read, in a phase app.js's poll reads again in, once booted
// Both stages:
//   R<i>:<snapshot>/<status>  read i settling. The snapshot, then the action status, each answer what
//               the relay held at some moment while the read was pending, the status no earlier than
//               the snapshot; a status carries the gate's paused flag: true read in the recovery's pause
//               (+paused), null read across PLAY's replacement of the control file (+null), false otherwise.
//               An outage read fails (503 SESSION_UNAVAILABLE), or (path 3, started before X, so forwarded to
//               the relay before it closed) answers the receipt.
//   R<i>:fail   an outage read refused (above); a resume read refused with the same 503
//               RELAY_UNAVAILABLE as the retry's
//   R<i>:<snapshot>/fail  the snapshot answering (as above), and the status, a GET of its own (app.js
//               getStatus), refused: at resume the same 503 RELAY_UNAVAILABLE; in the outage (path 3, a
//               read started before X) 503 SESSION_UNAVAILABLE once X has come
//   R<i>:<lost>, R<i>:D0/<lost>  path 3, a read started before X, once X has come: its snapshot GET, or
//               its status GET after the snapshot answered, forwarded before the relay closed and lost in
//               its shutdown: cut before the relay's headers, which the app answers 409 APP_UNAVAILABLE;
//               empty, a 200 whose body the app withholds (a SyntaxError in response.json()); reset, a
//               200 whose connection the app ends mid-body (a TypeError)
//   R<i>:stopping, R<i>:D0/stopping  path 3, once X has come: its snapshot GET, or (a read started before
//               X) its status GET after the snapshot answered, reaching the app between the loop's failure
//               and the manager clearing the session, which X folds into one step: refused before
//               forwarding, 503 RELAY_UNAVAILABLE
//   R<i>:timeout, R<i>:<snapshot>/timeout  path 1, a resume read: its snapshot GET, or its status GET
//               after the snapshot answered, waiting on relay access's proof of the new relay
//               (relay-access.js:157) past the controller's 8 s deadline (action-controller.js bounded, one
//               per GET), which rejects it with TIMEOUT
// A poll's or a hint-clear's read starts only while no read is pending: a start while a read whose answer
// can still be applied is pending joins it (reconcile). A start while only a stale read is pending (one a
// disconnect came after) starts a new read beside it (#396): connect(), and the reconcile after a failed
// send, then wait on the new one. The
// 503 RELAY_UNAVAILABLE is answered once at most in an ordering, to a retry (in the stop window or at
// resume) or to a resume read (its snapshot or its status). The stop window's refusals of outage reads
// (R<i>:stopping, R<i>:D0/stopping) are outside that bound: every outage read X has come for can meet
// one, and the ordering can still take the bounded 503 after them. At resume a read (path 1) or a retry
// times out once at most in an ordering.
//
// Checks. After each event: every POST is the fold's request; on the next decision no notice; on GAP
// no retry offer; on the old one the request is kept unless STALE_DECISION reached it while it was
// current, and then the closed-decision notice shows; on GAP, GAP2 and NEXT the request is gone only
// once the table applied a snapshot with no D0 decision, or the decision was closed (STALE_DECISION
// reached the request while it was held, whatever the controller's decision: #403); a snapshot the
// table applies is never older than a view it already has, nor paired with a status for another
// decision; no retry is offered while a send is unsettled,
// after the acceptance was seen, or on a closed decision, and a press then sends nothing; the event's
// work has settled (twenty-four more turns change nothing). When the outage settles: one POST for the fold
// and one for each press, and the retry is offered exactly when no 200 ok and no receipt read (a read
// started before X) was seen. At the end (the next decision open on a booted table, nothing pending or queued, no poll due):
// no request, idle, input enabled, no notice, and a fold sends a new request for the next decision.
// Liveness: from every state reached, some ordering still ends there; a state that only cycles (a poll
// that keeps reading the same answer) fails.
import fs from 'node:fs';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createActionController } from '../../server/public/action-controller.js';
import { publicSnapshot } from '../../server/server.js';

// The phases in which app.js's 2.5 s poll reads again (app.js:2495), read from that line itself, so Q
// follows the code it models.
function pollPhases() {
  const source = fs.readFileSync(new URL('../../server/public/app.js', import.meta.url), 'utf8');
  const line = source.match(/if \(booted && actionController && (\[[^\]]*\])\.includes\(actionController\.state\.phase\)\) void actionController\.reconcile\(\);/);
  if (!line) throw new Error('server/public/app.js no longer has the 2.5 s poll this sweep models');
  return new Set(JSON.parse(line[1].replaceAll("'", '"')));
}

// The fold's decision: `legal` in test/table-ux.test.js.
const legal = { decisionId: 'd-1-preflop-1', potTotal: 150, callAmount: 50, minRaiseTo: 100, maxRaiseTo: 1000, canRaise: true };

// The controller as test/table-ux.test.js's fixture() builds it, with the model's answers: session
// storage, request ids, and the 15 ms read and send timeout (no timer runs during an ordering).
function fixture(options) {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
  const sent = [];
  let serial = 0;
  const controller = createActionController({
    gameEpoch: 'game-a', storage, uuid: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
    timeoutMs: 15,
    postAction: async (body) => { sent.push(body); return options.post(body); },
    getSnapshot: async () => options.snapshot(),
    getStatus: async () => options.status(),
    onSnapshot: (snapshot) => options.onSnapshot(snapshot),
  });
  return { values, controller, sent };
}

// The depth the time bound leaves out, one flag each (all off: the sweep test/table-ux.test.js runs).
// test/fold-resume-sweep-depth.test.js turns them on.
export const DEPTH_FLAGS = ['moreWithResumeD', 'timeoutWithMore', 'timeoutWithResumeD', 'moreInPath3', 'readTimeoutInPath3'];

// Explores one path and returns its counts and its first failures. `depth` turns on flags of DEPTH_FLAGS;
// `limit` is the transition count past which the sweep fails instead of truncating.
export async function exploreFoldResume(path, { depth: wanted = {}, limit = 150000 } = {}) {
  for (const flag of Object.keys(wanted)) if (!DEPTH_FLAGS.includes(flag)) throw new Error(`unknown sweep depth flag ${flag}`);
  const depth = Object.fromEntries(DEPTH_FLAGS.map((flag) => [flag, wanted[flag] === true]));
  const deferred=()=>{const d={};d.promise=new Promise((resolve,reject)=>{d.resolve=resolve;d.reject=reject;});return d;};
  // Microtasks only, as in the rows: no timer runs during an ordering, so the request timeout cannot fire.
  // Every event's work settles within twenty-four turns: thirteen is the least that passes on Node 22, 24
  // and 26 alike (twelve fail settledAfter), twenty-four leave a margin, and thirty explore the same graph.
  // Awaiting the one resolved promise takes the same single turn as awaiting a new one each time.
  const tick=Promise.resolve();
  const flush=async()=>{for(let turn=0;turn<24;turn+=1)await tick;};
  // The replay's last event must have settled: twenty-four more turns change nothing. Every event of an
  // ordering was the last event of an ordering explored before it, so this covers every event. It looks
  // at all the world holds that can change without an event: the controller's state and its storage,
  // the sends and the reads, the views the table applied (onSnapshot), the boot and the settled sends.
  const settledAfter=async(w,at)=>{
    const look=()=>JSON.stringify([w.f.controller.state,[...w.f.values],w.f.sent.length,w.posts.length,w.reads.length,w.booted,
      w.firstSettled,w.retries.map((retry)=>retry.settled),w.rendered,w.shown,w.appliedOther]);
    const before=look();await flush();
    if(look()!==before)w.errors.push(`${at}: the event was still running after the flush`);
  };
  const NOTE='folding to the 3-bet';
  const NEXT_ID='d-2-preflop-1';
  // GAP: the host's view carries legal actions only when the host is to act (engine/views.js:86), so the
  // relay holds no decision (shared/multiplayer-publish.js nextDecisionFromViews; the lobby game's other
  // seats are AI), its action-status answers none (action-receipts.js status(null), server.js:1795), and
  // a POST meets STALE_DECISION (action-receipts.js:356).
  // The snapshot bodies are the relay's own (server.js publicSnapshot, hostSnapshot :1008): hint null with
  // hints off, as in the lobby journey, and an empty log, coach and training. The views hold only what
  // the controller reads (legal, gameOver); `#383 app orders` (test/lobby-engine-fault.test.js) runs the
  // engine's own views through app.js.
  const snap=(revision,view)=>publicSnapshot({revision,view,log:[],coach:[],training:[],trainingAnnotations:{},handReplays:{}});
  const VIEWS={D0:snap(1,{legal,gameOver:false}),
    GAP:snap(2,{toAct:'ai-1',gameOver:false}),
    GAP2:snap(3,{toAct:'ai-2',gameOver:false}),
    NEXT:snap(4,{legal:{...legal,decisionId:NEXT_ID},gameOver:false})};
  // app.js postAction: a non-2xx answer {code} becomes {code, ok:false}; response.json() throws a
  // SyntaxError on an empty or cut body, fetch a TypeError on a cut connection.
  const RESULT={paused:{ok:false,code:'GAME_PAUSED'},ok:{ok:true},cut:new TypeError('Failed to fetch'),
    empty:new SyntaxError('Unexpected end of JSON input'),unavailable:{ok:false,code:'APP_UNAVAILABLE'},
    timeout:new Error('TIMEOUT'),stale:{ok:false,code:'STALE_DECISION'},refused:{ok:false,code:'RELAY_UNAVAILABLE'}};
  // app.js getSnapshot and getStatus turn a refusal into AUTHORITY_UNAVAILABLE with the body's code (one
  // object for each, as the controller reads only `message` and `code`).
  const REFUSED={1:Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'SESSION_UNAVAILABLE'}),
    2:Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'RELAY_UNAVAILABLE'})};
  const CUT=Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:'APP_UNAVAILABLE'});
  const answer=(post,name)=>RESULT[name] instanceof Error?post.reject(RESULT[name]):post.resolve(RESULT[name]);
  const RANK={accepted:1,delivered:2};
  const POLLED=pollPhases();
  // What one read can see: the relay's world at some moment while it was pending, as a label:
  // <decision>[:<receipt on D0>][+paused]. parseSeen reads it back.
  const seenAs=(world)=>world.relay==='down'?'fail'
    :`${world.decision!=='D0'?world.decision:`D0:${world.receipt??'none'}`}${world.gate==='paused'?'+paused':''}`;
  const parseSeen=(seen)=>{const flag=/\+(paused|null)$/.exec(seen);const [decision,receipt=null]=(flag?seen.slice(0,flag.index):seen).split(':');
    return {decision,receipt,paused:flag?(flag[1]==='paused'?true:null):false};};
  // The relay's action-status (server.js:1781-1798, action-receipts.js status): on D0 the receipt it
  // holds, on GAP and GAP2 no decision, on NEXT unreceived with no request. The managed loop runs with
  // control protocol 1 (session-manager.js recoverPaused), so the status carries the action gate's
  // paused flag (server.js:1796): true in the recovery's pause (see UP and PLAY), false otherwise. (It
  // is absent only when another seat holds the relay's decision, server.js:1790-1792; the lobby game's
  // other seats are AI, so the relay holds none on GAP and GAP2.)
  const status=(w,seen)=>{
    const {decision,receipt,paused}=parseSeen(seen);const gate={paused};
    if(decision==='NEXT')return {ok:true,decisionId:NEXT_ID,requestId:null,phase:'unreceived',...gate};
    if(decision==='GAP'||decision==='GAP2')return {ok:true,decisionId:null,requestId:null,phase:'unreceived',...gate};
    return receipt==='none'?{ok:true,decisionId:legal.decisionId,requestId:null,phase:'unreceived',...gate}
      :{ok:true,decisionId:legal.decisionId,requestId:w.request.requestId,phase:receipt,...gate};
  };
  // A view the relay publishes after the stream reopened reaches it in order (server.js sendCommitted,
  // after=lastId); one published before is in the view the stream reopened on (C), or older than it.
  const setWorld=(w,change)=>{
    const before=w.world.decision;Object.assign(w.world,change);
    if(w.opened&&w.world.decision!==before)w.stream.push(w.world.decision);
    if(w.opening)w.opening.add(w.world.decision);
    for(const read of w.reads)if(!read.done)read.window.add(seenAs(w.world));
  };
  const pendingRetry=(w)=>w.retries.find((retry)=>!retry.delivered);
  const stage1Done=(w)=>w.answered&&w.disconnects>0&&w.firstSettled&&w.retries.every((retry)=>retry.settled);
  // An ordering's i-th event: applied, then flushed; the ordering's last one is also checked.
  const step=async(w,event,i,last)=>{
    const {f}=w;
    w.lastMark=w.errors.length;await apply(w,event);await flush();if(last){await settledAfter(w,event);await probe(w,event);}
    if(w.stage===1&&stage1Done(w)){
      w.stage=2;w.stage2At=i+1;
      // The outage's end: one POST for the fold and one for each press, and the retry is offered
      // exactly when no 200 ok and no receipt read (a read started before X) was seen.
      if(f.sent.length!==1+w.retries.length)w.errors.push(`${f.sent.length} POSTs for ${w.retries.length} presses when the outage settled`);
      if(f.controller.state.canRetry===w.accepted)w.errors.push(`the retry is ${w.accepted?'':'not '}offered when the outage settled`);
    }
  };
  const replay=async(path,events)=>{
    // Path 1: the app server refuses the fold while the loop is down (app-server.js:684-689), so the
    // relay holds no receipt for it. Path 3: the relay accepted the fold before the fault and keeps its
    // receipt (server.js:1689-1694 records it before the POST answers), which the resumed loop applies
    // (lobby-engine-fault.mjs:41-43); its relay closes at the outage, as path 1's already has. The
    // loop's poll took the receipt (delivered), or, when the fold came between two polls
    // (test/host-fold-fault-resume.test.js path 3), none did and it stays accepted until the resumed
    // loop drains it (UP:accepted, DELIVER). The outage's reads that reach the relay report the receipt
    // delivered, so UP:accepted is swept only in an ordering where none did (`reported`, kept in the
    // signature until UP); reads that find the fold still accepted before X are not swept.
    const w={path,events,world:{relay:path===1?'down':'up',decision:'D0',receipt:path===3?'delivered':null,gate:'playing'},stage:1,stage2At:null,
      loopFailed:path===1,posts:[],reads:[],retries:[],answered:null,firstSettled:false,hints:path===3?1:0,hinted:0,paused:false,pressedAfterPaused:false,disconnects:0,since:0,
      opened:false,opening:null,reconnected:false,booted:false,stream:[],disconnects2:0,refusals:0,timeouts:0,reported:false,closed:false,accepted:false,known:0,checkedPosts:0,errors:[],
      shown:1,rendered:0,appliedOther:false,
      snapshot:()=>VIEWS.D0,status:()=>status(w,'D0:none')};
    w.post=()=>{const post=deferred();w.posts.push(post);return post.promise;};
    // The newest view revision the table was given (connect, observe, an applied snapshot), and whether
    // it applied a snapshot with no D0 decision: what may release the request off D0. w.rendered is the
    // revision of the view app.js has on screen (ui.view): a snapshot the controller applies is rendered
    // unless older than it (app.js onSnapshot, :2391-2393), a stream view if newer (applyMessage, :2427).
    // connect() renders nothing (app.js onopen). The revisions name the views: 1 D0, 2 GAP, 3 GAP2, 4 NEXT.
    const onSnapshot=(snapshot)=>{
      if(snapshot.revision>=w.rendered)w.rendered=snapshot.revision;
      if(snapshot.revision<w.shown)w.errors.push(`the table applied revision ${snapshot.revision} after revision ${w.shown}`);
      // reconcile reads the snapshot, then the status (w.status answers the read that just settled).
      if((snapshot.view?.legal?.decisionId??null)!==w.status().decisionId)w.errors.push(`the table applied a snapshot of ${snapshot.view?.legal?.decisionId??'no decision'} with a status of ${w.status().decisionId??'none'}`);
      w.shown=Math.max(w.shown,snapshot.revision);if(snapshot.view?.legal?.decisionId!==legal.decisionId)w.appliedOther=true;
    };
    const f=fixture({post:()=>w.post(),snapshot:()=>w.snapshot(),status:()=>w.status(),onSnapshot});w.f=f;
    await f.controller.connect(VIEWS.D0);
    // A reconcile reads the snapshot, then the action status (action-controller.js reconcile); the read
    // starts with the first and settles (R) with both answers.
    w.snapshot=()=>{const read={d:deferred(),stage:w.stage,disconnects:w.disconnects,beforeFailure:!w.loopFailed,
      window:new Set([seenAs(w.world)]),done:false};w.reads.push(read);return read.d.promise;};
    f.controller.send('fold',undefined,NOTE).then(()=>{w.firstSettled=true;});
    await flush();
    w.request=f.sent[0];
    if(w.request?.note!==NOTE)w.errors.push('the fold does not carry its intent note');
    // The checks run after the replay's last event only: an earlier event's were run, and reported, when
    // its ordering was the one explored, and a press that sends nothing changes nothing (sendAction and
    // retry() return before any change).
    if(!events.length){await settledAfter(w,'the POST went out');await probe(w,'the POST went out');}
    w.lastMark=0;
    for(const [i,event] of events.entries())await step(w,event,i,i===events.length-1);
    return w;
  };
  const apply=async(w,event)=>{
    const {controller}=w.f;const [kind,...rest]=event.split(':');const end=rest.join(':');const d0=controller.state.decisionId===legal.decisionId;
    // The stream fails when the relay closes (server.js:1911-1920 ends every SSE client; app-transport.js
    // calls onerror, app.js disconnect()), and again on a reconnect attempt before it reopens: the relay
    // not yet back, or the app server's 503 to its events request or its snapshot (app-transport.js:98,
    // app.js onopen's catch).
    if(kind==='D'){w.disconnects+=1;w.since=0;
      if(w.stage===2){w.disconnects2+=1;w.opened=false;w.opening=null;w.stream=[];}
      controller.disconnect();return;}
    w.since+=1;
    // Path 3's loop fails (X): its relay closes (server.js:1911-1920), then the manager clears the session
    // and reports error in one step (session-manager.js:485-502, observeRun's catch, after requestStop).
    // From then the app server answers a POST GAME_PAUSED (app-server.js:684-689) and a read 503
    // SESSION_UNAVAILABLE (:691-712) without reaching a relay.
    if(kind==='X'){w.loopFailed=true;setWorld(w,{relay:'down'});return;}
    if(kind==='A'){answer(w.posts[0],end);w.answered=end;if(end==='ok')w.accepted=true;if(end==='paused')w.paused=true;}
    else if(kind==='Q'||kind==='H'){if(kind==='H')w.hinted+=1;void controller.reconcile();}
    // The recovery (the journey's #recover, session-manager.js:736-745): recoverPaused starts the loop
    // paused (startPaused; the action gate paused, game-loop.js:2315) with its relay listening, and once
    // the loop has parked (pause() resolves, game-loop.js pauseBarrier) resumePlay opens the gate and the
    // manager reports playing. Before parking, the barrier drains a receipt the relay already holds
    // (waitOnlyForUser with drain: no wait, game-loop.js:8129-8150, :8289-8299): path 3's fold is applied
    // in the pause, so the gate opens only after APPLY there; path 1's relay holds none.
    else if(kind==='UP')setWorld(w,{relay:'up',gate:'paused',...(end==='accepted'?{receipt:'accepted'}:{})});
    // resumePlay replaces the control file by a rename (game-loop.js:8193, app-files.js writePrivateJson);
    // a status read that opened the old file just before fails its fstat check (nlink 0) and reports
    // `paused: null` (readActionGatePaused, session-control.js:19-20, :40-46): any read pending across
    // PLAY may answer that, with the relay's world just before it.
    else if(kind==='PLAY'){for(const read of w.reads)if(!read.done&&w.world.relay==='up')read.window.add(`${seenAs(w.world).replace(/\+paused$/,'')}+null`);setWorld(w,{gate:'playing'});}
    // The resumed loop's wait takes the receipt (server.js deliverSlot, action-receipts.js:381-385); the
    // engine then applies the fold and publishes views with no host decision (GAP), then the host's next.
    else if(kind==='DELIVER')setWorld(w,{receipt:'delivered'});
    else if(kind==='APPLY')setWorld(w,{decision:'GAP',receipt:null});
    else if(kind==='MORE'){w.more=true;setWorld(w,{decision:'GAP2'});}
    else if(kind==='TURN')setWorld(w,{decision:'NEXT'});
    else if(kind==='P'){const retry={post:w.posts.length,settled:false,result:null,delivered:false,beforeFailure:!w.loopFailed};w.retries.push(retry);
      if(w.stage===1&&w.paused)w.pressedAfterPaused=true;
      controller.retry().then(()=>{retry.settled=true;});}
    else if(kind==='S'){
      // The relay meets the retry (server.js handleAction): on D0 it accepts the request, or answers the
      // same request again, 200 ok (action-receipts.js:366-369), and emits hint-clear to the open streams
      // (server.js:1694, clearHintClients); on GAP or NEXT STALE_DECISION (action-receipts.js:356). The
      // relay is back by then (see P). Or the app server refuses it before the relay, 503
      // RELAY_UNAVAILABLE (app-server.js:788): it reads state.json pinned by lstat, open and fstat
      // (tools/relay-access.js:45, :122) while the engine replaces the file by rename on every step
      // (engine/state.js:39, :65). Reads go through the same proxy (R<i>:fail). In the outage the app
      // server answers GAME_PAUSED once the loop has left playing (app-server.js:684-689, no
      // cancellation proof); before, it forwards the press like the fold (see A), and the relay, still
      // up, answers the same request's idempotent 200 and emits a hint-clear to the stream it still has.
      const retry=pendingRetry(w);
      retry.result=end;if(end==='refused')w.refusals+=1;if(end==='timeout'&&w.stage===2)w.timeouts+=1;
      if(end==='ok'){if(!w.world.receipt)setWorld(w,{receipt:'accepted'});if(w.opened)w.stream.push('HINT');else if(!w.disconnects)w.hints+=1;}
    }
    else if(kind==='Y'){const retry=pendingRetry(w);const held=controller.state.requestId===w.request.requestId;const current=d0&&held;
      // Y:timeout: the controller's deadline passing before the answer (see the resume's Y).
      const lost=end==='timeout';if(lost)w.timeouts+=1;
      answer(w.posts[retry.post],lost?'timeout':retry.result);retry.delivered=true;
      if(retry.result==='ok'&&current&&!lost){w.accepted=true;w.known=Math.max(w.known,RANK.accepted);}
      // An answer that ends the request held closes its decision whatever decision the controller holds
      // (action-controller.js sendAction, #403).
      if(retry.result==='stale'&&held)w.closed=true;
      if(retry.result==='paused')w.paused=true;}
    // app.js:2451-2461: onopen reads the snapshot (getSnapshot, app.js:2345, then a status read inside
    // it), then connect() on it; the relay may publish meanwhile, so the view connect() gets can be older
    // than the relay's. The stream's body is read only once onopen has resolved (app-transport.js), and
    // booted is set then (the poll needs it, app.js:2495).
    else if(kind==='OPEN'){w.opened=true;w.opening=new Set([w.world.decision]);}
    else if(kind==='C'){w.reconnected=true;w.opening=null;w.shown=Math.max(w.shown,VIEWS[end].revision);
      controller.connect(VIEWS[end]).then(()=>{w.booted=true;});}
    else if(kind==='O'){
      const item=w.stream.shift();
      // app.js:2437-2438: a hint-clear for the decision on screen (ui.view, w.rendered) starts a read, for
      // another does nothing. The relay's hint-clear names the accepted retry's decision: D0. The view on
      // screen can differ from the controller's (connect() renders nothing).
      if(item==='HINT'){if(w.rendered===VIEWS.D0.revision)void controller.reconcile();}
      // app.js applyMessage (2427) renders a stream view only if newer than the one on screen, and render
      // (1934) then passes it to observe(); an older one is dropped before observe().
      else if(VIEWS[item].revision>w.rendered){w.rendered=VIEWS[item].revision;w.shown=Math.max(w.shown,VIEWS[item].revision);
        controller.observe(VIEWS[item].view,{revision:VIEWS[item].revision});}
    }
    else{
      const read=w.reads[Number(kind.slice(1))];read.done=true;
      // app.js getSnapshot and getStatus: a non-2xx answer becomes an AUTHORITY_UNAVAILABLE error with the
      // body's code. The outage's read meets the app server's 503 SESSION_UNAVAILABLE once the manager has
      // cleared the session; a resume read the same 503 RELAY_UNAVAILABLE as the retry's
      // (tools/app-server.js:785, the proxy refusing while the relay it would pin is replaced).
      const refused=()=>REFUSED[read.stage];
      if(end==='fail'){if(read.stage===2)w.refusals+=1;read.d.reject(refused());return;}
      // A GET that outlasts the controller's 8 s deadline (action-controller.js bounded, :86-96, one for
      // the snapshot and one for the status), which rejects it with TIMEOUT and aborts it.
      if(end==='timeout'){w.timeouts+=1;read.d.reject(RESULT.timeout);return;}
      if(end.endsWith('/timeout')){w.timeouts+=1;w.status=()=>{throw RESULT.timeout;};read.d.resolve(VIEWS[end.split('/')[0]]);return;}
      // A GET the app forwarded before the relay closed, lost in its shutdown: cut before the relay's
      // headers, which the proxy answers 409 APP_UNAVAILABLE (app-server.js openUpstream :66, hostError
      // :975-996); or after them, a 200 whose body the proxy withholds once the game is no longer the
      // manager's or the relay no longer bound (proxyGame's forwarding loop, :826-829, then res.end()),
      // which app.js's response.json() fails as a SyntaxError; or a 200 whose connection it ends when the
      // closing relay ends the upstream mid-body (hostError: res.destroy()), a TypeError.
      const LOST={cut:CUT,empty:RESULT.empty,reset:RESULT.cut};
      // Or a GET that reaches the proxy once the loop has failed but before the manager has cleared the
      // session: relay access refuses it before forwarding while the loop's stop is requested (game-loop.js
      // requestStop :8553 sets stopRequested, which relay-access.js observe :106 denies as STOPPING), and
      // the proxy answers 503 RELAY_UNAVAILABLE (app-server.js:785), as it does a resume read; the manager
      // clears the session only after requestStop (session-manager.js:485-502).
      LOST.stopping=REFUSED[2];
      if(LOST[end]){read.d.reject(LOST[end]);return;}
      const [snapshot,seen]=end.split('/');
      // The status is a GET of its own (app.js getStatus), so the snapshot can answer and the status meet
      // the refusal, or be lost.
      if(seen==='fail'||LOST[seen]){if(seen==='fail'&&read.stage===2)w.refusals+=1;const error=LOST[seen]??refused();w.status=()=>{throw error;};read.d.resolve(VIEWS[snapshot]);return;}
      w.status=()=>status(w,seen);read.d.resolve(VIEWS[snapshot]);
      const {receipt}=parseSeen(seen);if(receipt==='delivered'&&w.path===3&&read.stage===1)w.reported=true;
      if(RANK[receipt]&&read.disconnects===w.disconnects&&d0){w.accepted=true;w.known=Math.max(w.known,RANK[receipt]);}
    }
  };
  const probe=async(w,at)=>{
    const {controller,sent}=w.f;const state=controller.state;
    for(;w.checkedPosts<sent.length;w.checkedPosts+=1)
      if(JSON.stringify(sent[w.checkedPosts])!==JSON.stringify(w.request))w.errors.push(`${at}: POST ${w.checkedPosts+1} is not the fold's request`);
    if(sent.length!==1+w.retries.length)w.errors.push(`${at}: ${sent.length} POSTs for ${w.retries.length} retries`);
    // Off D0 the request goes only with a read the table applied (a stale one keeps it), or a close.
    if(state.decisionId!==legal.decisionId&&state.requestId===null&&!w.appliedOther&&!w.closed)
      w.errors.push(`${at}: the request was released with no current read`);
    // The answer that closed the decision released its request (#403), whatever decision the controller holds.
    if(w.closed&&state.requestId===w.request.requestId)w.errors.push(`${at}: the closed decision's request is still held`);
    // app.js's dock sends the controller's decision (sendAction passes none): while the table shows another
    // (connect() took a view no read has applied yet), input is shut (#396).
    const onScreen={0:null,1:legal.decisionId,2:null,3:null,4:NEXT_ID}[w.rendered];
    if(state.decisionId!==onScreen&&!state.disabled)w.errors.push(`${at}: input is open on ${state.decisionId??'no decision'} while the table shows ${onScreen??'no decision'}`);
    // A notice belongs to the decision on screen: once the table shows the next decision it shows none.
    if(state.decisionId===NEXT_ID){if(state.notice&&onScreen===NEXT_ID)w.errors.push(`${at}: the next decision shows ${state.notice.code}`);return;}
    // GAP and GAP2: no retry is offered (the journey would press it).
    if(state.decisionId!==legal.decisionId){if(state.canRetry)w.errors.push(`${at}: a retry is offered on GAP`);return;}
    // The decision is closed once STALE_DECISION reached the request while it was held: the old view
    // shows the closed-decision notice (the journey's poll then waits, lobby-engine-fault.mjs) and offers
    // or sends nothing more.
    const {closed}=w;
    if(closed&&!['STALE_DECISION','DECISION_CLOSED'].includes(state.notice?.code))w.errors.push(`${at}: the closed decision shows ${state.notice?.code??'no notice'}`);
    // connect() keeps a view newer than the snapshot it is handed (action-controller.js connect, #396), as
    // observe() and a read do: once the table applied a snapshot with no D0 decision, onopen's older
    // snapshot of D0 does not take the controller back to it.
    if(w.appliedOther)w.errors.push(`${at}: the controller went back to D0 after it applied a newer view`);
    else if(state.requestId!==w.request.requestId&&!closed)w.errors.push(`${at}: the request was released`);
    const unsettled=!w.firstSettled||w.retries.some((retry)=>!retry.settled);
    if(state.canRetry&&(unsettled||w.accepted||closed))
      w.errors.push(`${at}: a retry is offered ${unsettled?'while a send is unsettled':w.accepted?'after the acceptance was seen':'on the closed decision'}`);
    if(unsettled||w.accepted||closed){
      // Neither is awaited: a press that wrongly sends leaves its POST pending.
      const key=signature(w);const before=sent.length;void controller.retry();void controller.send('fold');await flush();
      if(signature(w)!==key)w.pressed=true;
      if(sent.length!==before){w.errors.push(`${at}: a press sent a POST`);w.retries.push({settled:true,delivered:true});}
    }
  };
  const enabled=(w)=>{
    const {state}=w.f.controller;const next=[];const reading=w.reads.some((read)=>!read.done);
    if(w.stage===1){
      if(!w.answered)for(const name of (w.path===1?['paused']:['ok','cut','empty','unavailable',...(w.disconnects?['timeout']:[])]))next.push(`A:${name}`);
      // A read starts while the table is connected: the hint-clear the relay emits on accepting the
      // fold (server.js:1694, app.js:2437; path 3, once, in any phase), or the 2.5 s poll in a
      // waiting phase (app.js:2495), as often as it fires. A start while a current read is pending joins
      // it; neither is swept while any read is pending.
      if(!w.disconnects&&w.hinted<w.hints&&!reading)next.push('H');
      if(!w.disconnects&&POLLED.has(state.phase)&&!reading)next.push('Q');
      // Path 3's loop fails once (X); the stream fails only after its relay has closed.
      if(!w.loopFailed)next.push('X');
      if(w.loopFailed&&(!w.disconnects||(w.disconnects===1&&w.since>0&&(!w.answered||reading||pendingRetry(w)))))next.push('D');
      // The journey's drive (lobby-session-journey.mjs, FOLD_DRIVE) starts an evaluation only while the
      // manager is playing, and the evaluation presses the retry the table offers. The app server answers
      // GAME_PAUSED only once the loop has left playing (app-server.js:684-689), so after that answer
      // only an evaluation already started can still press: once.
      const retry=pendingRetry(w);
      if(!retry&&state.canRetry&&!w.pressedAfterPaused)next.push('P');
      if(retry&&!retry.result){
        // Path 3: before the loop fails, the press reaches the relay (200 ok, or the answers of the relay
        // closing under it). After, the app server answers GAME_PAUSED at once; a press sent before can
        // still meet the closing relay or time out, one sent after meets GAME_PAUSED, or the stop's 503
        // before the manager clears the session (relay-access.js:106 STOPPING; app-server.js:785).
        const names=w.path===1?['paused']:w.loopFailed&&!retry.beforeFailure?['paused',...(w.refusals<1?['refused']:[])]:[...(w.loopFailed?['paused']:[]),'cut','empty','unavailable',...(w.world.relay==='up'?['ok']:[]),
          ...(w.disconnects?['timeout']:[]),...(w.refusals<1?['refused']:[])];
        for(const name of names)next.push(`S:${name}`);
      }
      if(retry&&retry.result)next.push('Y');
    }else{
      const retry=pendingRetry(w);const {relay,decision,receipt}=w.world;
      // A read started before the outage is answered before the resumed relay listens: the relay
      // answers a status read synchronously (server.js:1781-1798), the app server answers at once
      // when the relay is gone (app-server.js:691-712), and the closing relay ends every connection
      // (server.js:1919), which the app server answers APP_UNAVAILABLE (app-server.js openUpstream).
      const {gate}=w.world;
      if(relay==='down'&&!w.reads.some((read)=>!read.done&&read.stage===1)){next.push('UP');
        if(w.path===3&&w.world.decision==='D0'&&w.world.receipt==='delivered'&&!w.reported)next.push('UP:accepted');}
      if(relay==='up'&&gate==='paused'&&(w.path===1||decision!=='D0'))next.push('PLAY');
      if(relay==='up'&&decision==='D0'&&receipt==='accepted')next.push('DELIVER');
      if(relay==='up'&&decision==='D0'&&receipt==='delivered')next.push('APPLY');
      // The loop's own steps after the fold run once the gate is open (the parked loop waits, game-loop.js
      // pauseBarrier).
      if((w.path===1||depth.moreInPath3)&&gate==='playing'&&decision==='GAP'&&(w.disconnects2<1||depth.moreWithResumeD)&&(!w.timeouts||depth.timeoutWithMore))next.push('MORE');
      if(gate==='playing'&&(decision==='GAP'||decision==='GAP2'))next.push('TURN');
      // The journey polls only once the game is playing again (lobby-session-journey.mjs:300,
      // await state('playing')), and presses the retry each time the table offers it
      // (lobby-engine-fault.mjs resumePollScript).
      if(!retry&&relay==='up'&&gate==='playing'&&state.canRetry)next.push('P');
      if(retry&&!retry.result){next.push(`S:${decision==='D0'?'ok':'stale'}`);if(w.refusals<1)next.push('S:refused');
        // Or (see Time bound) the app still proving the new relay (relay-access.js:157) when the
        // controller's 8 s deadline aborts the POST (action-controller.js bounded); the proxy then refuses
        // to forward it, its response gone (app-server.js revalidate: res.destroyed).
        if(w.timeouts<1&&(!w.more||depth.timeoutWithMore)&&(w.disconnects2<1||depth.timeoutWithResumeD))next.push('S:timeout');}
      // Or the relay accepted it and the deadline passes before its answer arrives: the relay
      // records the receipt before it answers (server.js:1684-1694), and the aborted POST loses the 200.
      if(retry&&retry.result){next.push('Y');if(retry.result==='ok'&&w.timeouts<1&&(!w.more||depth.timeoutWithMore)&&(w.disconnects2<1||depth.timeoutWithResumeD))next.push('Y:timeout');}
      if(!w.opened&&relay==='up')next.push('OPEN');
      if(w.opened&&!w.reconnected)for(const view of w.opening)next.push(`C:${view}`);
      // A reconnect attempt that began before the relay came back can still fail (app-transport.js:98),
      // as can one whose snapshot the app server refuses (app.js onopen's catch: disconnect()).
      if(!w.reconnected&&w.disconnects2<1&&(!w.more||depth.moreWithResumeD)&&(!w.timeouts||depth.timeoutWithResumeD))next.push('D');
      if(w.booted&&w.stream.length)next.push('O');
      if(w.booted&&POLLED.has(state.phase)&&!reading)next.push('Q');
    }
    w.reads.forEach((read,i)=>{
      if(read.done)return;
      // An outage read fails (app-server.js:691-712, or the closing relay's cut connection); in path 3
      // a read the app forwarded before the relay closed can still answer with the receipt after the
      // stream failed, as in the rows marked +.
      if(read.stage===1){next.push(`R${i}:fail`);if(w.path===3&&read.beforeFailure)next.push(`R${i}:D0/D0:accepted`,`R${i}:D0/D0:delivered`);
        // Once X has come, the read's GETs the app forwarded before the relay closed can be lost in its
        // shutdown (its snapshot, or its status after the snapshot answered), and its status GET, sent
        // once the snapshot answered, can meet the app server's refusal.
        if(w.path===3&&read.beforeFailure&&w.loopFailed){for(const lost of ['cut','empty','reset'])next.push(`R${i}:${lost}`,`R${i}:D0/${lost}`);next.push(`R${i}:D0/fail`);}
        // Once X has come, any of its GETs not yet forwarded can meet the stop's refusal: the snapshot, or
        // (a read started before X whose snapshot answered) the status.
        if(w.path===3&&w.loopFailed){next.push(`R${i}:stopping`);if(read.beforeFailure)next.push(`R${i}:D0/stopping`);}
        return;}
      // A resume read starts with the relay up and sees its world move forward only (the window is in
      // that order): the snapshot is any decision held up to the moment the status is read.
      const seen=[...read.window];const labels=new Set();
      seen.forEach((status,j)=>{for(const earlier of seen.slice(0,j+1))labels.add(`R${i}:${parseSeen(earlier).decision}/${status}`);});
      next.push(...labels);
      if(w.refusals<1){next.push(`R${i}:fail`);for(const decision of new Set(seen.map((status)=>parseSeen(status).decision)))next.push(`R${i}:${decision}/fail`);}
      // Or, in path 1 (see Time bound), a GET waits on relay access's proof of the new relay
      // (relay-access.js use, :157) past the controller's deadline: the snapshot, or the status after the
      // snapshot answered.
      if((w.path===1||depth.readTimeoutInPath3)&&w.timeouts<1&&(!w.more||depth.timeoutWithMore)&&(w.disconnects2<1||depth.timeoutWithResumeD)){next.push(`R${i}:timeout`);for(const decision of new Set(seen.map((status)=>parseSeen(status).decision)))next.push(`R${i}:${decision}/timeout`);}
    });
    return next;
  };
  const finished=(w)=>w.stage===2&&w.booted&&w.world.decision==='NEXT'&&w.f.controller.state.decisionId===NEXT_ID
    &&!POLLED.has(w.f.controller.state.phase)
    &&!w.stream.length&&!w.reads.some((read)=>!read.done)&&!pendingRetry(w)&&w.retries.every((retry)=>retry.settled);
  // The dedup key (see the header). A pending read's ticket is current exactly when no disconnect came
  // after it: while a read is pending only disconnect() moves the controller's revision (the bump in
  // sendAction's GAME_PAUSED branch needs a cancellation proof, which no answer here carries).
  const signature=(w)=>{const state=w.f.controller.state;return JSON.stringify([state.phase,state.requestId===w.request.requestId,
    state.requestId===null,state.decisionId,state.canRetry,state.disabled,
    state.notice,state.errorCode,[...w.f.values],
    w.stage,w.world,w.accepted,w.known,w.closed,w.refusals,w.timeouts,(w.stage===1||w.world.relay==='down')&&w.reported,w.shown,w.rendered,w.appliedOther,
    w.stage===1?[w.loopFailed,Boolean(w.answered),w.firstSettled,w.hints-w.hinted,w.paused,w.pressedAfterPaused,w.disconnects,w.since>0]:[w.opened,w.opening&&[...w.opening],w.reconnected,w.disconnects2,Boolean(w.more),w.booted,w.stream],
    w.retries.filter((retry)=>!retry.settled||!retry.delivered).map((retry)=>[retry.result,retry.delivered,retry.settled,retry.beforeFailure]),
    w.reads.filter((read)=>!read.done).map((read)=>[read.stage,read.beforeFailure,read.disconnects===w.disconnects,[...read.window]])]);};
  const finish=async(w)=>{
    const {controller,sent}=w.f;const state=controller.state;
    if(state.requestId!==null||state.phase!=='idle'||state.canRetry||state.disabled||state.notice)
      w.errors.push(`the next decision ends ${JSON.stringify({requestId:state.requestId,phase:state.phase,canRetry:state.canRetry,disabled:state.disabled,notice:state.notice})}`);
    const before=sent.length;const folding=controller.send('fold');await flush();
    if(sent.length!==before+1||sent.at(-1).decisionId!==NEXT_ID||sent.at(-1).requestId===w.request.requestId)w.errors.push('a fold on the next decision is not a new request');
    else answer(w.posts.at(-1),'ok');
    await folding;
  };
  const seen=new Set();const failed=[];let transitions=0,ends=0;
  // The explored graph: each state's successors and the first ordering that reached it.
  const next=new Map(),first=new Map(),endStates=new Set();
  const fail=(events,errors)=>{if(errors.length)failed.push(`${events.join(' ')} → ${[...new Set(errors)].join('; ')}`);};
  // The ordering pushed last is popped next, and continues in its parent's world, still live, instead of
  // a replay from the start, unless the parent's press changed the dedup key: the parent's last event
  // has settled (settledAfter), so the next event meets the world a replay gives it.
  let parentWorld=null,replays=0;const started=performance.now();
  const queue=[[[],null,null]];
  while(queue.length){
    const [events,parent,from]=queue.pop();
    const continued=parentWorld!==null&&from===parentWorld.events&&!parentWorld.w.pressed?parentWorld.w:null;parentWorld=null;
    let w;transitions+=1;
    // An ordering whose replay throws is a failure of that ordering, not of the sweep.
    try{if(continued){w=continued;await step(w,events.at(-1),events.length-1,true);}else{replays+=1;w=await replay(path,events);}}
    catch(error){fail(events,[`threw ${error.message}`]);continue;}
    if(transitions>limit)throw new Error(`path ${path}: more than ${limit} transitions`);
    fail(events,w.errors.slice(w.lastMark));
    const key=signature(w);
    if(parent!==null)next.get(parent).add(key);
    if(seen.has(key))continue;
    seen.add(key);first.set(key,events);next.set(key,new Set());
    if(finished(w)){ends+=1;endStates.add(key);const mark=w.errors.length;await finish(w);fail(events,w.errors.slice(mark));continue;}
    const possible=enabled(w);
    if(!possible.length){fail(events,[`stuck: ${JSON.stringify(w.f.controller.state)} ${JSON.stringify(w.world)}`]);continue;}
    for(const event of possible)queue.push([[...events,event],key,events]);
    parentWorld={events,w};
  }
  // Liveness: from every state the sweep reached, some ordering still opens the next decision. A
  // state that only cycles (a poll that keeps reading the same answer) fails here.
  const back=new Map([...seen].map((state)=>[state,[]]));
  for(const [state,successors] of next)for(const successor of successors)back.get(successor).push(state);
  const live=new Set(endStates);const work=[...endStates];
  while(work.length)for(const state of back.get(work.pop()))if(!live.has(state)){live.add(state);work.push(state);}
  for(const state of seen)if(!live.has(state))fail(first.get(state),['from here the next decision never opens']);
  return {states:seen.size,transitions,replays,ms:Math.round(performance.now()-started),ends,failures:failed.length,failed:failed.slice(0,3)};
}

// test/table-ux.test.js runs each path in a worker thread: node:test tracks every promise of its own
// thread (async hooks), which made the sweep several times slower there.
// In its worker no error needs a stack: the sweep reports orderings, not throw sites, and capturing a
// stack for each refused read and each error the controller throws was a third of the sweep's time.
// Nor does any request timer fire: the sweep runs in microtasks alone, so the event loop never turns
// while it explores, and the controller's AbortController is never aborted. Building a real one for
// each read and send was a fifth of the sweep's time on Node 20; a stand-in holds one signal.
if (!isMainThread && workerData?.foldResumeSweep) {
  Error.stackTraceLimit = 0;
  const signal = new AbortController().signal;
  globalThis.AbortController = class { signal = signal; abort() {} };
  parentPort.postMessage(await exploreFoldResume(workerData.path, { depth: workerData.depth, limit: workerData.limit }));
}
