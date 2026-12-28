import { createLobbyCommandClient } from "./lobby-command-client.js";
import {normalizeSetup} from '../../shared/game-setup.js';
import {formatAmount} from './chip-format.js';
import { uuid } from './uuid.js';
import { createShellBridge } from './shell-bridge.js';
import { renderQr, copyText } from './invite.js';
import { openHelp, helpButton, wireHelpMenu } from './help-panel.js';
import { paintShellContext } from './shell-context.js';
import { spectatorCardsChoice } from './seat-format.js';
import { HOST_TOKEN_KEY, goToLogin, isRemoteHostPage, loginPath, markLogoutStarted, reloadWhenRestored } from './remote-host.js';
const $ = (id) => document.getElementById(id),
  form = $("setup-form");
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.has("token")) {
  sessionStorage.setItem("holdem-app-token", fragment.get("token"));
  history.replaceState(null, "", location.pathname);
}
// The remote host listener signs in with a password; without a session go to its login page and
// stop here (the navigation replaces this page).
const remoteHost = isRemoteHostPage();
if (remoteHost && !sessionStorage.getItem(HOST_TOKEN_KEY)) {
  location.replace(loginPath());
  await new Promise(() => {});
}
if (remoteHost) reloadWhenRestored();
let appliedDefaults = false;
let rejoinFor = null;
let snapshot = null,
  busy = false,
  selecting = false,
  frameId = null,
  confirmation = null,
  viewingRecord = false;
// Local boot screen between "게임 시작" and the server's `starting` state, so the
// click answers at once. Cleared when the command settles.
let preparing = null;
let qrFor = null;
let roomShown;
let aiShown;
// The total-seats choice made before a room opened; a live room shows its own count in its place.
let seatsHeld = null;
let startingSeen = null;
let bootShown = false;
let validationShown = false;
const shellBridge = createShellBridge({
  frame: $("table"),
  identity: () => (snapshot?.gameId && snapshot.gameEpoch ? { gameId: snapshot.gameId, gameEpoch: snapshot.gameEpoch } : null),
  onContext: paintContext,
});
const labels = {
  lobby: "로비",
  starting: "게임 준비 중",
  playing: "게임 중",
  pausing: "일시정지하는 중",
  paused: "일시정지",
  stopping: "게임 종료 중",
  finalizing: "결과 정리 중",
  completed: "게임 완료",
  ended: "게임 종료",
  error: "확인이 필요합니다",
  external: "다른 게임 실행 중",
};
async function api(url, options = {}) {
  const headers = {
    authorization: `Bearer ${sessionStorage.getItem("holdem-app-token") ?? ""}`,
    ...options.headers,
  };
  const { timeoutMs, ...init } = options;
  const response = await fetch(url, {
    ...init,
    headers,
    // 시작 명령은 즉시 accepted를 받고 250ms 간격 폴링으로 진행하지만, 그 폴링
    // 한 건이라도 여기서 끊기면 사용자에게는 시작 실패로 보인다. 앱 서비스는
    // game-loop와 같은 프로세스라 부트 중 응답이 밀릴 수 있다. 서버가 자기 상한
    // 안에서 끝낼 수 있는 일을 클라이언트가 먼저 포기하면 안 되므로, 오래 걸리는
    // 라우트는 `timeoutMs`로 자기 상한을 명시한다.
    signal: options.signal ?? AbortSignal.timeout(timeoutMs ?? 30000),
  });
  const data = await response.json();
  if (response.status === 401 && remoteHost) {
    // An expired, logged-out-elsewhere or re-keyed remote session: sign in again. A refusal during
    // this tab's own logout is that logout, and goToLogin leaves the navigation to it.
    sessionStorage.removeItem(HOST_TOKEN_KEY);
    goToLogin({ expired: true });
  }
  if (!response.ok)
    throw Object.assign(new Error(data.code ?? "연결 실패"), {
      status: response.status,
      // Only an INVALID_SETUP answer names the setup item the server refused.
      ...(data.code === "INVALID_SETUP" && typeof data.field === "string" ? { field: data.field } : {}),
      // #446: whether the measured run a refused restart found is known to be open (true) or only not ruled out (null).
      ...(data.code === "OPEN_RUN" ? { measuredRunOpen: data.measuredRunOpen === true ? true : null } : {}),
    });
  return data;
}
let interruptBusy=false;
// R3: set the moment pause is clicked (before the command is even accepted) so
// the table is inert at once; released only by a settled pause command, the
// authoritative state, or a different game (see syncTableInert).
let pauseLock=null;
function render() {
  if (!snapshot) return;
  const s = snapshot.state;
  const paused = s === "paused";
  const terminal=['completed','ended'].includes(s);
  viewingRecord=!!(!selecting && terminal && snapshot.gameId);

  syncTableInert();
  const interruptible=['playing','pausing'].includes(s) && snapshot.pendingDecision?.status==='running' && snapshot.pendingDecision.softWait===true;
  $('interrupt-decision').hidden=!interruptible;
  $('interrupt-decision').disabled=interruptBusy;

  $("status").textContent = labels[s] ?? s;
  if (snapshot.pendingDecision?.freshSessionAuthorized) $("status").textContent = '새 세션으로 재시도 중';
  if (snapshot.pendingDecision?.status === 'running' && snapshot.pendingDecision.softWait) $("status").textContent = 'AI가 계속 생각하고 있습니다';
  const recovery = snapshot.pendingDecision && snapshot.pendingDecision.status !== 'running';
  const stopping = !paused && (s === 'pausing' || Boolean(pauseLock));
  let technical = '';
  $("pause-message").textContent = stopping && !recovery ? '일시정지하는 중입니다. 진행 중인 작업을 마치면 멈춥니다.' : recovery
    ? (snapshot.pendingDecision.status === 'unsafe'
      ? snapshot.pendingDecision.code === 'JEV_REQUEST_CLOSE_UNCONFIRMED' ? 'JEV 요청 종료를 확인하지 못했습니다. 앱 서비스를 종료한 뒤 다시 열어 복구하세요.' : snapshot.pendingDecision.code === 'JEV_ENGINE_APPLY_UNCONFIRMED' ? '액션 적용 여부를 확인할 수 없어 재시도할 수 없습니다. 게임을 종료하거나 앱 재개로 기록을 확인하세요.' : '실행 종료를 확인할 수 없어 재시도할 수 없습니다. 게임 종료 후 진단하세요.'
      : snapshot.pendingDecision.retryable === false ? '입력 오류로 재시도할 수 없습니다. 게임을 종료하세요.'
      : `AI 결정을 보존했습니다 (${snapshot.pendingDecision.code ?? '복구 대기'}). 재시도하거나 종료하세요.`) : '일시정지 중입니다.';
  if (recovery) {
    const pending = snapshot.pendingDecision;
    const d = pending.diagnostics;
    // Raw reply details help diagnosis but are not the message: fold them away.
    if (d?.lastRejection) {
      const r = d.lastRejection;
      technical += `직전 회신 action=${r.action}${r.amount === null ? '' : ` amount=${r.amount}`} → ${r.detail}; 자동 교정 ${d.corrections}회. `;
    }
    if (pending.retryWillCorrect) $("pause-message").textContent += ' 재시도하면 교정 안내를 함께 보냅니다.';
    if (pending.freshSessionAvailable) $("pause-message").textContent += ' 같은 무효 회신이 반복되면 이 좌석의 새 세션으로 재시도할 수 있습니다.';
    if (pending.freshSessionAuthorized) $("pause-message").textContent = '새 세션으로 재시도 중';
    if (pending.diagnosticsQuarantined) technical += '진단 기록이 손상되어 격리됨.';
  }
  // A decision waiting for recovery is a warning, not the ordinary paused note.
  $("pause-message").classList.toggle('is-warning', Boolean(recovery));
  $("pause-tech").hidden = !technical;
  $("pause-tech-text").textContent = technical.trim();
  $("pause-progress").hidden = !(stopping && s === 'pausing');
  // The open menu makes the veil inert, so the dialog carries its own status
  // (only one of the two is ever exposed); elapsed seconds stay out of it.
  setLiveText($("pause-progress-reasons"), pauseProgressText(snapshot.pausing));
  $("pause-progress-elapsed").textContent = pauseElapsedText(snapshot.pausing);
  $("retry-decision").hidden = !recovery || snapshot.pendingDecision?.retryable === false;
  $("retry-decision").disabled = busy || !snapshot.allowedCommands.includes('retry-decision');
  $("retry-fresh-session").hidden = !snapshot.pendingDecision?.freshSessionAvailable;
  $("retry-fresh-session").disabled = busy || !snapshot.allowedCommands.includes('retry-decision');
  $("fresh-session-yes").disabled = busy || !snapshot.pendingDecision?.freshSessionAvailable;
  if (!paused || !snapshot.pendingDecision?.freshSessionAvailable) $("fresh-session-dialog").close();
  $("resume").hidden = !!recovery;
  $("setup").hidden = !(selecting || s === "lobby");
  $("game").hidden =
    !viewingRecord &&
    (selecting ||
      !["playing", "pausing", "paused", "stopping", "finalizing"].includes(s));
  document.body.classList.toggle('has-game', !$("game").hidden);
  $("menu").hidden = !["playing", "pausing", "paused"].includes(s);
  // Stays usable while pausing so a closed menu can be reopened to watch progress.
  $("menu").disabled = busy && !pauseLock;
  $("menu").textContent = paused ? "일시정지 메뉴" : "일시정지 · 메뉴";
  $("result").hidden =
    selecting || !["completed", "ended", "error", "external"].includes(s);
  $("result-title").textContent = labels[s] ?? s;
  $("result-message").textContent =
    s === "ended"
      ? "중도 종료했습니다. 진행 중이던 핸드는 성적에 포함하지 않습니다."
      : s === "completed"
        ? "게임을 완료했습니다."
        : errorSummary(snapshot);
  $("recover").hidden = !snapshot.allowedCommands.includes("resume");
  $("review").hidden = !["completed", "ended"].includes(s);
  $("result-restart").hidden = !snapshot.allowedCommands.includes("restart");
  $("result-end").hidden = !snapshot.allowedCommands.includes("end");
  $("result-end").disabled = busy || !snapshot.allowedCommands.includes("end");
  const room = snapshot.room;
  $('seat-management').hidden = room?.status !== 'open';
  if (room?.status !== 'open' || rejoinFor?.roomId !== room?.roomId
    || !room?.participants?.some(row=>row.participantId===rejoinFor?.participantId)) {
    rejoinFor=null;$('rejoin-link').value='';$('rejoin-link').hidden=true;
  }
  $('managed-seats').replaceChildren(...(room?.participants ?? []).map(row=>{
    const item=document.createElement('li');item.dataset.participantId=row.participantId;
    item.textContent=`${row.name}${row.connected ? ' ●' : ' (오프라인)'} `;
    const rejoin=document.createElement('button');rejoin.type='button';rejoin.textContent='재입장 링크';
    rejoin.disabled=busy||room.status!=='open';rejoin.dataset.action='reissue';
    rejoin.onclick=async()=>{
      try {
        const result=await roomOp('reissue',{participantId:row.participantId});
        if(snapshot.room?.roomId!==room.roomId||snapshot.room?.status!=='open')return;
        rejoinFor={roomId:room.roomId,participantId:row.participantId};
        $('rejoin-link').value=new URL(result.link,room.links?.[0]??location.origin).href;
        $('rejoin-link').hidden=false;$('rejoin-link').select();
      } catch(error) {showError(error);}
    };
    const remove=document.createElement('button');remove.type='button';remove.textContent='좌석 비우기';
    remove.disabled=busy||room.status!=='open';remove.dataset.action='remove';
    remove.onclick=()=>roomOp('remove',{participantId:row.participantId}).catch(showError);
    item.append(rejoin,remove);return item;
  }));
  if ($('live-observers')) $('live-observers').hidden = !room || !['open','locked'].includes(room.status);
  if ($('live-spectator-cards')) $('live-spectator-cards').textContent = `관전자에게 보이는 카드: ${room?.spectatorCards === 'public' ? '공개된 카드만' : '모든 카드'}`;
  for (const id of ['spectator-count','live-spectator-count']) if ($(id)) $(id).textContent=String(room?.spectators?.length ?? 0);
  for (const id of ['room-spectators','live-spectators']) {
    if (!$(id)) continue;
    $(id).replaceChildren(...(room?.spectators ?? []).map(row=>{
      const item=document.createElement('li');
      item.textContent=`${row.name}${row.connected ? ' ●' : ' (오프라인)'} `;
      const remove=document.createElement('button');remove.type='button';remove.textContent='내보내기';
      remove.onclick=()=>roomOp('remove',{participantId:row.participantId}).catch(showError);
      item.append(remove);return item;
    }));
  }
  if ($("room-panel")) {
    $("room-panel").hidden = !room;
    if (room) {
      $("join-code").textContent = room.joinCode ?? "";
      $("room-status").textContent = {open: "참가 대기 중", locked: "게임 중 · 참가 잠김", closed: "세션 닫힘"}[room.status] ?? room.status;
      $("room-status").dataset.status = room.status;
      if ($("room-spectator-cards")) $("room-spectator-cards").textContent = room.spectatorCards === "public" ? "공개된 카드만" : "모든 카드";
      $("join-links").replaceChildren(
        ...(room.links ?? []).map((link) => {
          const item = document.createElement("li");
          item.textContent = link;
          return item;
        }),
      );
      $("room-participants").replaceChildren(
        ...(room.participants ?? []).map((row) => {
          const item = document.createElement("li");
          item.textContent = `${row.name}${row.connected ? " ●" : ""}`;
          return item;
        }),
      );
      $("room-close").disabled = room.status === "locked";
      // A closed room keeps its status line, but the table size goes back to
      // the AI count (a closed session has no participants to seat).
      const roomLive = ["open", "locked"].includes(room.status);
      $("room-panel").dataset.status = room.status;
      $("ai-count").hidden = roomLive;
      $("ai-count-field").hidden = roomLive;
    } else {
      $("ai-count").hidden = false;
      $("ai-count-field").hidden = false;
    }
  }
  $("result-restart").disabled = busy || !snapshot.allowedCommands.includes("restart");
  // #288: a waiver settles the result without the review; the button says so.
  $("result-end").textContent = snapshot.recoveryExit?.waivesReview ? '리뷰 없이 결과 정리'
    : snapshot.recoveryExit?.mode === 'finalize' ? '기록을 버리고 결과 정리' : '게임 종료';
  $("result-modes").hidden = !snapshot.allowedCommands.includes("start");
  // #286: "back" leaves the setup screen for what it was opened over: the
  // pause menu of a paused game, or the result of a finished one.
  const resultBehind = selecting && terminal && Boolean(snapshot.gameId);
  $("back").hidden = !(selecting && paused) && !resultBehind;
  $("back").textContent = resultBehind ? "직전 게임 결과 보기" : "일시정지 메뉴로 돌아가기";
  $("start").disabled =
    busy ||
    !snapshot.allowedCommands.some((c) =>
      ["start", "replace-current"].includes(c),
    );
  for (const id of ["resume", "restart", "modes", "end"])
    $(id).disabled = busy || !paused;
  if (!paused && !stopping) $("pause-dialog").close();
  if (!snapshot.gameId || (selecting && terminal)) {
    frameId=null;$("table").removeAttribute('src');
  } else if (frameId!==snapshot.gameId && ['playing','paused','pausing','stopping','finalizing','completed','ended'].includes(s)) {
    // #486: a frame is attached once per game, and one attached with a null epoch would be refused for good. A poll
    // without an epoch only takes another game's table away; the next poll brings the epoch.
    if (snapshot.gameEpoch) {
      frameId=snapshot.gameId;
      $("table").src=`/table?${new URLSearchParams({appGame:snapshot.gameId,epoch:snapshot.gameEpoch,...(terminal?{terminal:'1'}:{})})}`;
    } else {
      frameId=null;$("table").removeAttribute('src');
    }
  }
  // Shell extras live outside render(): tests run this function alone in a VM.
  if (typeof paintShell === "function") paintShell();
}
// One place decides whether the table accepts input: a local pause lock, a
// non-playing state, or any open dialog. Called from render, dialog close and
// the dialog observer, so closing the menu never unlocks a pending pause.
function syncTableInert() {
  if (!snapshot) return;
  // An end state or another game unlocks; a settled pause unlocks on the first
  // snapshot fetched after it settled (refresh). A paused snapshot alone does
  // not: it may be a late answer to a refresh from before this pause.
  // An epoch that is not known (#486) is not another game's.
  if (pauseLock && (['finalizing','completed','ended','error'].includes(snapshot.state)
    || snapshot.gameId !== pauseLock.gameId
    || (snapshot.gameEpoch && pauseLock.gameEpoch && snapshot.gameEpoch !== pauseLock.gameEpoch))) pauseLock = null;
  $("table").inert = Boolean(pauseLock) || (!["playing","finalizing","completed","ended"].includes(snapshot.state)) || Boolean(document.querySelector('dialog[open]'));
  $("table-lock").hidden = !(pauseLock || snapshot.state === 'pausing');
  setLiveText($("table-lock-detail"), snapshot.state === 'pausing' ? pauseProgressText(snapshot.pausing) : '');
  $("table-lock-elapsed").textContent = snapshot.state === 'pausing' ? pauseElapsedText(snapshot.pausing) : '';
}
// What the pause is waiting for, by kind (design §8.1). The elapsed seconds
// are separate so live regions announce a change of reasons, not every tick.
function pauseProgressText(pausing) {
  const w = pausing?.waitingFor ?? {};
  const children = (w.explain ?? 0) + (w.evaluate ?? 0) + (w.solve ?? 0);
  const parts = [w.explain ? `학습 설명 ${w.explain}건` : '', w.evaluate ? `학습 평가 ${w.evaluate}건` : '',
    w.solve ? `솔버 분석 ${w.solve}건` : '', !children && w.training ? `학습 분석 ${w.training}건` : '',
    w.coach ? `코치 노트 ${w.coach}건` : '', w.resolver ? 'AI 코치 연결 확인' : '',
    w.other ? `기타 작업 ${w.other}건` : ''].filter(Boolean);
  return parts.length ? `마무리 중: ${parts.join(' · ')}` : '현재 결정을 마치는 중입니다.';
}
function pauseElapsedText(pausing) {
  const since = Date.parse(pausing?.since ?? '');
  return Number.isFinite(since) ? ` · ${Math.max(0, Math.round((Date.now() - since) / 1000))}초째` : '';
}
// Rewrite a live region only when its words change.
function setLiveText(node, text) { if (node.textContent !== text) node.textContent = text; }
// #264: a study-service refusal comes before a game is committed (the lobby is
// back where it was) or once a game exists: a start after its commit, or a
// resume. On this code's paths the latter leaves that game current in `error`,
// kept for 불러오기; the former never leaves `error` with a current game.
function errorText(code, snap = snapshot) {
  if (code === "STUDY_SERVICE_INCOMPATIBLE" && snap?.state === "error" && snap.gameId)
    return errorMessages.STUDY_SERVICE_INCOMPATIBLE_KEPT +
      (snap.allowedCommands?.includes("end") ? " 이어 갈 수 없으면 게임을 종료할 수 있습니다." : "");
  return errorMessages[code];
}
// #274: the sanitized server answers behind a failure — the first refusal and, when a recheck
// answered differently, that one — as closed status/code pairs only (the snapshot projects
// them; nothing else is ever shown).
function rejectionText(detail) {
  const closed = (tuple) => Number.isInteger(tuple?.httpStatus) && tuple.httpStatus >= 100 && tuple.httpStatus <= 599
    && typeof tuple.serverCode === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(tuple.serverCode);
  const first = detail?.rejection;
  if (!closed(first)) return "";
  const recheck = detail?.recheckRejection;
  const later = closed(recheck) ? ` · 재확인 ${recheck.httpStatus} ${recheck.serverCode}` : "";
  return ` (서버 응답 ${first.httpStatus} ${first.serverCode}${later})`;
}
// #273: an error state names what stopped the run and, when its cleanup then failed too,
// what still blocks it. Both are closed codes; a code without a message here is described in
// words that name no code — a raw code is never shown. The sanitized server answers behind the
// run failure (#274) are shown whenever the snapshot projects them, whatever the codes are.
function errorSummary(snap) {
  const main = errorText(snap.error, snap) ?? "현재 게임 상태를 확인해 주세요.";
  if (snap.state !== "error") return main;
  const cause = snap.errorDetail?.run ?? null;
  const rejection = rejectionText(snap.errorDetail);
  if (cause && cause !== snap.error) {
    const causeText = errorMessages[cause]
      ?? "게임이 먼저 다른 이유로 멈췄고 그 기록은 보존되어 있습니다. 불러오기로 이어서 확인해 주세요.";
    return `${main} 처음 멈춘 이유: ${causeText}${rejection}`;
  }
  return `${main}${rejection}`;
}
let refreshFailures=0;
// Counts refreshes as they start, so a settled pause is released only by a
// snapshot requested after it settled, and an answer older than the one
// already shown is dropped (it would repaint a stale state).
let refreshSeq=0;
let appliedSeq=0;
// #286: a page opened on a game that had already finished lands on the lobby,
// its result one click away (#back); a game that finishes while the page is
// open still shows its result first and keeps the table. Decided once per page
// load, by the first snapshot applied (a failed refresh decides nothing).
let landingDecided=false;
const landsOnLobby = (snap) => ["completed", "ended"].includes(snap.state) && Boolean(snap.gameId);
async function refresh() {
  const seq = ++refreshSeq;
  const next = await api("/api/app");
  if (seq < appliedSeq) return;
  appliedSeq = seq;
  snapshot = next;
  refreshFailures=0;
  if (pauseLock?.settledSeq !== undefined && seq > pauseLock.settledSeq) pauseLock = null;
  if (!landingDecided) {
    landingDecided = true;
    if (landsOnLobby(snapshot)) selecting = true;
  }
  if (!appliedDefaults && snapshot.defaultSetup) {
    const defaults = snapshot.defaultSetup;
    for (const [key, value] of Object.entries(defaults)) {
      const field = form.elements.namedItem(key);
      // (the ante is set below, not copied)
      if (!field || key === "ante" || key === "anteBbPercent") continue;
      if (key === "mode") {
        for (const radio of field) radio.checked = radio.value === value;
      } else if (field.type === "checkbox") field.checked = value;
      else {
        // A valid result time the menu does not list gets its own choice
        // rather than silently becoming another one.
        if (key === "resultHoldSec" && field.options && ![...field.options].some((option) => option.value === String(value)))
          field.add(new Option(`${value}초`, String(value)));
        field.value = String(value);
      }
    }
    // #498: a new tournament starts with the big-blind ante. This is the only place that says so. lobby.html keeps "none" and
    // a setup without the key still means no ante, so a tournament that was handed over (a prefill) keeps the ante it had or
    // had not. A cash setup has none to say: a tournament chosen after it is a new one. (Both controls were held until now,
    // so no choice of the user's is overwritten: see where they are disabled, below.)
    const fresh = defaults.mode !== "tournament";
    form.elements.ante.value = fresh || defaults.ante === "bb" ? "bb" : "off";
    form.elements.anteBbPercent.value = String((fresh ? undefined : defaults.anteBbPercent) ?? 100);
    form.elements.ante.disabled = false;
    form.elements.anteBbPercent.disabled = false;
    if (defaults.levelEvery !== undefined) form.elements.levelMode.value = "hands";
    else if (defaults.levelMinutes !== undefined) form.elements.levelMode.value = "time";
    if (defaults.mode === "cash-training" && defaults.stack !== undefined) {
      form.elements.cashStackUnit.value = "chips";
      form.elements.cashStack.value = String(defaults.stack);
    }
    // A custom payout list (parts of 10000) fills the percent field.
    if (Array.isArray(defaults.payouts)) {
      form.elements.payouts.value = "custom";
      form.elements.payoutShares.value = defaults.payouts.map((share) => share / 100).join(", ");
    }
    // Seats a roster fills are not AI seats: the table the prefill names has totalSeats, host included.
    if (Array.isArray(defaults.participants) && defaults.participants.length >= 1 && Number.isInteger(defaults.totalSeats))
      form.elements.aiCount.value = String(defaults.totalSeats - 1);
    appliedDefaults = true;
    form.onchange();
  }
  render();
}
const BOOT_ORDER = ["sweep", "runtime-probe", "relay", "player-warmup"];
// Online mode only while a session is open or playing; a closed room object
// lingers in the snapshot for its status line.
const roomIsLive = () => ["open", "locked"].includes(snapshot?.room?.status);
function paintShell() {
  const s = snapshot.state;
  const booting = !!preparing || s === "starting";
  startingSeen = s === "starting" ? startingSeen ?? Date.now() : null;
  $("boot").hidden = !booting;
  // Move focus to the boot screen once: the start button it came from is hidden.
  if (booting && !bootShown) $("boot-title").focus({ preventScroll: true });
  bootShown = booting;
  if (booting) {
    $("setup").hidden = true;
    $("result").hidden = true;
    $("game").hidden = true;
    document.body.classList.remove("has-game");
    paintBoot();
  }
  $("status").classList.toggle("ui-sr-only", s === "lobby" && !booting);
  $("coach-chip").hidden = snapshot.upperStatus !== "probing" || !document.body.classList.contains("has-game");
  // A room opened, closed or resized changes the seats the setup is checked against.
  if (roomSeatsOf() !== roomShown) { roomShown = roomSeatsOf(); updateSetupSummary(); }
  // Guests sitting down or leaving change the AI seats the "my tendency" opponents are checked against.
  if (roomAiOf() !== aiShown) { aiShown = roomAiOf(); updateSetupSummary(); }
  // A live room fixes its seat count: the selector shows it and stays still; closing the room gives back
  // the choice that was made before it opened.
  const seatsSelect = $("total-seats");
  if (seatsSelect) {
    if (roomIsLive()) {
      seatsHeld ??= { value: seatsSelect.value };
      seatsSelect.disabled = true;
      seatsSelect.value = String(snapshot.room.totalSeats);
    } else if (seatsHeld) {
      seatsSelect.value = seatsHeld.value;
      seatsSelect.disabled = false;
      seatsHeld = null;
    }
  }
  $("room-open").hidden = roomIsLive();
  // The choice is fixed when the room opens: a live room shows its own value and the selector stays still.
  if ($("spectator-cards")) {
    $("spectator-cards").disabled = roomIsLive();
    if (roomIsLive()) $("spectator-cards").value = snapshot.room.spectatorCards === "public" ? "public" : "all";
  }
  // Plain-http join links travel unencrypted; TLS sessions need no warning.
  $("tls-warning").hidden = !roomIsLive() || snapshot.room.tls === true;
  for (const id of ["join-code-block", "join-qr", "join-links", "join-copy", "room-rotate", "room-close"]) $(id).hidden = !roomIsLive();
  paintNotices();
  paintResultCard();
  paintInvite();
  if (!document.body.classList.contains("has-game")) paintContext(null);
  else paintContext(shellBridge.context);
  watchTrainingProgress();
}
function paintBoot() {
  const boot = snapshot.state === "starting" ? snapshot.boot : null;
  const stage = boot?.stage === "preparing" || !boot?.stage ? "sweep" : boot.stage;
  const opponent = preparing?.opponent ?? snapshot.setup?.opponentRuntime ?? form.elements.opponentRuntime.value;
  const index = stage === "ready" ? BOOT_ORDER.length : Math.max(0, BOOT_ORDER.indexOf(stage));
  for (const item of $("boot-steps").children) {
    const step = item.dataset.step;
    const at = BOOT_ORDER.indexOf(step);
    item.hidden = (step === "runtime-probe" || step === "player-warmup") && opponent !== "llm" && stage !== step;
    item.dataset.state = at < index ? "done" : at === index ? "active" : "waiting";
  }
  const probe = boot?.probe;
  $("boot-probe").textContent = !probe ? ""
    : probe.ok === null ? `${probe.runtime} 확인 중`
    : probe.ok ? `${probe.runtime} 연결됨` : `${probe.runtime} 사용 불가 · 다음 런타임 확인`;
  $("boot-hint").hidden = $("boot-steps").querySelector('[data-step="runtime-probe"]').hidden;
  // A service that predates the boot field reports no stages: show only the clock.
  const legacy = snapshot.state === "starting" && !Object.hasOwn(snapshot, "boot");
  $("boot-steps").hidden = legacy;
  if (legacy) $("boot-hint").hidden = true;
  const started = Date.parse(boot?.startedAt ?? "") || preparing?.since || startingSeen || Date.now();
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  $("boot-elapsed").textContent = seconds >= 60 ? `${Math.floor(seconds / 60)}분 ${seconds % 60}초` : `${seconds}초`;
}
function noticeState(key) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function paintNotices() {
  const notices = snapshot.notices;
  const items = Array.isArray(notices?.items) ? notices.items : [];
  const unclassified = Number.isSafeInteger(notices?.unclassified) ? notices.unclassified : 0;
  const omitted = Number.isSafeInteger(notices?.omitted) ? notices.omitted : 0;
  const total = items.length + (unclassified > 0 ? 1 : 0) + (omitted > 0 ? 1 : 0);
  $("notices").hidden = total === 0 || !!preparing || snapshot.state === "starting";
  if (total === 0) return;
  const level = items.some((item) => item.level === "error") ? "error" : items.some((item) => item.level === "warn") ? "warn" : "info";
  $("notices").dataset.level = level;
  const itemCount = items.reduce((sum, item) => sum + (Number.isSafeInteger(item.count) && item.count > 0 ? item.count : 1), 0);
  $("notices-count").textContent = String(itemCount + unclassified + omitted);
  $("notices-title").textContent = level === "info" ? "알림" : "확인이 필요한 알림";
  const key = `holdem.notices.v1:${snapshot.gameId ?? "lobby"}`;
  const stored = noticeState(key);
  // Only errors open the dropdown by themselves; everything else waits for a click.
  const open = stored ? stored === "open" : level === "error";
  $("notices-toggle").setAttribute("aria-expanded", String(open));
  $("notices-list").hidden = !open;
  $("notices-list").replaceChildren(...items.map((item) => {
    const li = document.createElement("li");
    li.dataset.level = item.level;
    li.textContent = item.count > 1 ? `${item.text} (${item.count}건)` : item.text;
    return li;
  }), ...(omitted > 0 ? [Object.assign(document.createElement("li"), {
    textContent: `그 밖의 알림 ${omitted}건`,
  })] : []), ...(unclassified > 0 ? [Object.assign(document.createElement("li"), {
    textContent: `진단 알림 ${unclassified}건 — 앱 로그에서 확인할 수 있어요.`,
  })] : []));
  const diagnostic = $("notices-list").lastElementChild;
  if (unclassified > 0 && diagnostic) diagnostic.dataset.kind = "diagnostic";
}
// The table's BB/chips selector writes the shared preference; follow it here.
window.addEventListener("storage", (event) => {
  if (event.key === "holdem.display-unit.v1" && document.body.classList.contains("has-game")) paintContext(shellBridge.context);
});
// The same choice made in this document's display settings.
window.addEventListener("holdem:display-unit", () => {
  if (document.body.classList.contains("has-game")) paintContext(shellBridge.context);
});
// Help and display settings: a small disclosure menu in the header.
wireHelpMenu();
$("open-rules").onclick = () => openHelp("rules");
$("jev-transfer-help").append(helpButton("privacy", "외부 전송"));
$("notices-toggle").onclick = () => {
  const open = $("notices-toggle").getAttribute("aria-expanded") !== "true";
  try { sessionStorage.setItem(`holdem.notices.v1:${snapshot?.gameId ?? "lobby"}`, open ? "open" : "closed"); } catch { /* per-tab only */ }
  $("notices-toggle").setAttribute("aria-expanded", String(open));
  $("notices-list").hidden = !open;
};
const RESULT_PRIMARY = {
  completed: ["result-restart", "review", "result-modes"],
  ended: ["review", "result-restart", "result-modes"],
  error: ["recover", "result-end", "result-restart"],
  external: ["recover", "result-modes"],
};
function paintResultCard() {
  const order = RESULT_PRIMARY[snapshot.state] ?? [];
  const primary = order.find((id) => !$(id).hidden);
  for (const id of ["review", "result-restart", "result-end", "result-modes", "recover"]) {
    const button = $(id);
    const danger = id === "result-end";
    button.classList.toggle("ui-btn--primary", id === primary && !danger);
    button.classList.toggle("ui-btn--secondary", id !== primary && !danger && id !== "result-modes");
  }
}
function paintInvite() {
  const link = roomIsLive() ? snapshot.room.links?.[0] ?? null : null;
  if (link === qrFor) return;
  qrFor = link;
  $("join-copy-status").textContent = "";
  $("join-copy-fallback").hidden = true;
  if (!link) { $("join-qr").replaceChildren(); return; }
  renderQr($("join-qr"), link);
}
function paintContext(context) {
  // The table cannot see a pause; the lobby can, so the level clock reads paused here.
  paintShellContext($("shell-context"), context, { paused: ["pausing", "paused"].includes(snapshot?.state) });
}
const errorMessages = {
  JEV_API_KEY_MISSING: '서버에 TYPESAFE_API_KEY를 설정한 뒤 다시 시작하세요.',
  JEV_SDK_UNAVAILABLE: '서버에서 npm ci로 JEV SDK를 설치하세요.',
  JEV_CONFIG_UNSUPPORTED: '저장된 JEV 버전을 지원하는 앱이 필요합니다. 기록은 보존됩니다.',
  OPPONENT_RUNTIME_MISMATCH: '저장된 상대 AI 방식과 요청 설정이 다릅니다.',
  JEV_AUTH_FAILED: 'TypeSafe API 키 인증에 실패했습니다. 서버 키 설정을 확인하세요.',
  JEV_RATE_LIMITED: 'TypeSafe 요청 한도에 도달했습니다. 잠시 후 재시도하세요.',
  JEV_SERVICE_UNAVAILABLE: 'TypeSafe 서비스를 사용할 수 없습니다. 잠시 후 재시도하세요.',
  BAD_PLAYER_RECOVERY: '저장된 AI 결정 기록을 검증할 수 없어 이어서 할 수 없습니다. 기록은 보존한 채 게임을 종료하거나 같은 설정으로 새 게임을 시작할 수 있습니다.',
  RETRY_NOT_APPLIED: '재시도 인가가 실행되기 전에 앱이 중단됐습니다. 필요하면 재시도를 다시 선택하세요.',
  INVALID_SETUP: "설정이 서로 맞지 않습니다. 인원, 스택, 핸드 수를 확인하세요.",
  TENDENCY_INSUFFICIENT:
    "내 성향 상대를 사용하려면 적격 기록 60핸드 이상이 필요합니다.",
  STALE_APP: "상태가 갱신됐습니다. 현재 화면을 확인한 뒤 다시 선택하세요.",
  COMMAND_PENDING: "이전 요청을 처리 중입니다. 잠시 기다려 주세요.",
  ACTIVE_GAME:
    "다른 실행에서 게임이 진행 중입니다. 그 게임을 먼저 정리해 주세요.",
  CURRENT_CHANGED:
    "다른 실행에서 현재 게임이 변경됐습니다. 로비를 새로고침해 주세요.",
  STUDY_LOCK_PERMISSION_DENIED:
    "학습 서비스를 시작하지 못했습니다. 저장소의 .training 폴더에 새 하위 폴더를 만들 권한이 없습니다(Windows는 그 폴더의 하위 폴더 만들기 거부 항목, 그 밖의 시스템은 쓰기 권한). 권한을 되돌린 뒤 다시 열어 주세요. 복구 도구로는 해결되지 않습니다.",
  STUDY_SERVICE_INCOMPATIBLE:
    "업그레이드 전에 시작한 학습 서비스가 실행 중이라 게임을 시작하지 않았습니다. 서버에서 node tools/study-service.js stop '<저장소 경로>'로 멈춘 뒤 다시 시작하세요.",
  // Lobby-only key (not a server code): the same refusal once the game exists.
  STUDY_SERVICE_INCOMPATIBLE_KEPT:
    "업그레이드 전에 시작한 학습 서비스가 이 게임을 거부했습니다. 게임은 저장되어 있습니다. 서버에서 node tools/study-service.js stop '<저장소 경로>'로 멈춘 뒤 불러오기로 이어 가세요.",
  RECOVERY_REQUIRED:
    "저장된 진행 정보를 자동으로 복구하지 못했습니다. 기록은 보존되어 있습니다.",
  SESSION_RECOVERABLE: "저장된 게임이 있습니다. 불러온 뒤 계속할 수 있습니다.",
  CHILD_CLOSE_UNCONFIRMED:
    "AI·코치 프로세스의 종료를 확인하지 못해 게임을 정리하지 못했습니다. 게임은 저장되어 있습니다. 불러오기를 누르면 정리를 다시 확인한 뒤 이어서 시작합니다.",
  CHILD_SIGNAL_FAILED:
    "AI·코치 프로세스에 종료 신호를 보내지 못해 게임을 정리하지 못했습니다. 불러오기로 정리를 다시 시도할 수 있습니다.",
  CHILD_STOP_UNCONFIRMED:
    "하위 프로세스의 종료를 확인하지 못해 게임을 정리하지 못했습니다. 불러오기로 정리를 다시 시도할 수 있습니다.",
  SERVER_STOP_UNCONFIRMED:
    "게임 서버의 종료를 확인하지 못해 게임을 정리하지 못했습니다. 불러오기로 정리를 다시 시도할 수 있습니다.",
  JEV_REQUEST_CLOSE_UNCONFIRMED:
    "JEV 요청의 종료를 확인하지 못해 게임을 정리하지 못했습니다. 불러오기로 정리를 다시 시도할 수 있습니다.",
  LOOP_LOCK_LOST:
    "이 실행이 게임 소유권을 잃어 정리 결과를 기록하지 못했습니다. 앱을 닫고 다시 열어 주세요.",
  SESSION_STOPPED:
    "게임이 재개되는 도중 멈췄습니다. 기록은 보존되어 있습니다. 같은 오류가 반복되면 게임을 종료하거나 새로 시작하세요.",
  RESUME_NOT_APPLIED:
    "불러오기가 게임 상태를 바꾸지 못했습니다. 기록은 보존되어 있습니다. 앱을 새로고침한 뒤 다시 시도하세요.",
  PUBLISH_REJECTED:
    "서버가 게임 기록 게시를 거부했습니다. 기록은 보존되어 있습니다.",
  PENDING_ANNOTATION_BLOCKED:
    "아직 게시되지 않은 학습 설명을 서버가 거부했고 안전하게 버릴 수 없어 멈췄습니다. 기록은 보존되어 있습니다.",
  REJECTION_AUDIT_FAILED:
    "서버가 거부한 학습 설명의 폐기 기록을 안전하게 남기지 못해 멈췄습니다. 게임 기록과 그 설명은 보존되어 있습니다. 게임 폴더의 폐기 감사 파일 자리가 다른 파일이나 폴더로 막혀 있지 않은지 확인한 뒤 불러오기를 누르면 정리를 다시 확인하고 이어서 시작합니다.",
  ATTEMPT_SYNC_FAILED:
    "게시 시도 기록을 안전하게 보존하지 못해 멈췄습니다. 기록은 보존되어 있습니다. 게임 폴더의 게시 시도 파일이 다른 파일과 연결되어 있지 않은지 확인한 뒤 불러오기로 이어 가세요.",
  SERVER_LISTENER_UNAVAILABLE:
    "게임 서버의 소유를 확인하지 못해 멈췄습니다. 기록은 보존되어 있습니다. 잠시 후 불러오기로 다시 확인할 수 있습니다.",
  // #274 recovery outcomes a run can stop with: what happened, in words, and what to do next.
  RELAY_BINDING_CHANGED:
    "게시 중 게임 서버가 바뀐 것으로 확인되어 보내지 않고 멈췄습니다. 기록은 보존되어 있습니다. 불러오기를 누르면 서버를 다시 확인하고 이어서 시작합니다.",
  RELAY_BINDING_UNVERIFIED:
    "게시 전에 게임 서버를 확인하지 못해 보내지 않고 멈췄습니다. 기록은 보존되어 있습니다. 잠시 후 불러오기로 다시 확인할 수 있습니다.",
  ATTEMPT_CHANGED:
    "다시 보내려던 게시 기록이 그사이 다른 기록으로 바뀌어 보내지 않았습니다. 아무것도 게시된 것으로 표시하지 않았고 두 기록 모두 보존되어 있습니다. 불러오기를 누르면 현재 기록부터 다시 확인합니다.",
  RETRY_BINDING_REQUIRED:
    "실패한 게시가 어느 기록을 보냈는지 확인되지 않아 자동으로 다시 보내지 않았습니다. 기록은 보존되어 있습니다. 불러오기를 누르면 기록을 다시 확인하고 이어서 시작합니다.",
  RETIRE_RESULT_UNBOUND:
    "다시 보낸 결과가 보내려던 게시와 일치하지 않아 아무것도 게시된 것으로 표시하지 않았습니다. 기록은 보존되어 있습니다. 불러오기를 누르면 다시 확인합니다.",
  ATTEMPT_NOT_RETIRABLE:
    "서버가 거부한 게시가 학습 설명만 담은 것이 아니어서 자동으로 정리하지 않았습니다. 기록은 보존되어 있습니다. 불러오기를 누르면 다시 확인합니다.",
  ANNOTATION_RETIRED:
    "이미 정리된 학습 설명을 게시된 것으로 표시하려 해 멈췄습니다. 설명과 기록은 보존되어 있습니다. 불러오기를 누르면 다시 확인합니다.",
  REJECTION_EVIDENCE_PENDING:
    "거부된 학습 설명의 정리가 아직 끝나지 않아 새 게시를 보류했습니다. 기록은 보존되어 있습니다. 불러오기를 누르면 정리를 먼저 끝내고 이어서 시작합니다.",
  REJECTION_EVIDENCE_UNAVAILABLE:
    "거부된 학습 설명의 정리 기록을 읽거나 보존하지 못해 멈췄습니다. 게임 기록과 설명은 보존되어 있습니다. 게임 폴더를 읽고 쓸 수 있는지 확인한 뒤 불러오기를 누르면 정리를 다시 확인합니다.",
  REJECTION_EVIDENCE_INVALID:
    "거부된 학습 설명의 정리 기록이 올바르지 않아 적용하지 않고 멈췄습니다. 게임 기록과 설명은 보존되어 있습니다. 불러오기를 누르면 다시 확인합니다.",
  REJECTION_EVIDENCE_MISSING:
    "거부된 학습 설명의 정리 기록이 없어 적용하지 않고 멈췄습니다. 게임 기록과 설명은 보존되어 있습니다. 불러오기를 누르면 다시 확인합니다.",
  STALE_ANNOTATION_AUTHORITY:
    "학습 설명 목록이 그사이 바뀌어 준비한 게시를 보내지 않았습니다. 기록은 보존되어 있습니다. 불러오기를 누르면 현재 목록으로 다시 준비합니다.",
  FINALIZATION_DEADLINE_EXCEEDED:
    "마무리 제한 시간을 넘겨 게시를 멈췄습니다. 기록은 보존되어 있습니다. 불러오기를 누르면 이어서 처리합니다.",
  ROOM_UNBOUND: "온라인 세션이 이 게임에 결합되어 있지 않습니다. 게임을 종료하거나 같은 설정으로 새로 시작하세요.",
  ROOM_FULL: "참가 인원이 가득 찼습니다.",
  JOIN_LOCKED: "이 주소는 잠시 참가가 잠겼습니다. 나중에 다시 시도하세요.",
  ROOM_LOCKED: "게임이 진행 중이라 참가하거나 세션을 닫을 수 없습니다.",
  NAME_TAKEN: "이미 쓰인 이름입니다. 다른 이름을 선택하세요.",
  UNAUTHORIZED:
    "접속 링크가 만료됐습니다. start game으로 로비 링크를 다시 열어 주세요.",
  NO_PLAYER_RUNTIME:
    "사용 가능한 LLM 플레이어가 없습니다. 런타임 연결을 확인해 주세요.",
};
function showError(e) {
  $("error").dataset.kind = e?.code === "INVALID_SETUP" ? "setup" : "";
  $("error").textContent =
    errorText(e.code) ?? errorText(e.message) ??
    "요청을 완료하지 못했습니다. 연결과 현재 게임 상태를 확인해 주세요.";
}
const commands = createLobbyCommandClient({
  request: api,
  storage: sessionStorage,
  onPoll: refresh,
});
// Whether the command still stored for confirmation is this lock's own pause.
function storedPause(lock) {
  const stored = commands.pendingCommand;
  return Boolean(lock?.requestId && stored?.kind === "pause" && stored.requestId === lock.requestId);
}
async function command(kind, setup, extra = {}) {
  if (busy) return;
  let refocusStart = false;
  let menuAfter = false;
  let sent = false;
  viewingRecord = false;
  busy = true;
  if (["start", "replace-current", "restart"].includes(kind)) {
    preparing = { since: Date.now(), opponent: setup?.opponentRuntime ?? snapshot.setup?.opponentRuntime ?? null };
  }
  render();
  $("error").textContent = "";
  try {
    const payload = {
      requestId: uuid(),
      expectedInstanceId: snapshot.instanceId,
      expectedAppRevision: snapshot.appRevision,
      expectedGameId: snapshot.gameId,
      expectedSelectionVersion: snapshot.selectionVersion,
      kind,
      ...(kind === 'retry-decision' ? { decisionId: snapshot.pendingDecision?.decisionId } : {}),
      ...(setup ? { setup } : {}),
      ...extra,
    };
    // The lock belongs to this pause request: if it is never stored (another
    // command is pending) or is refused, nothing else would release it.
    if (kind === "pause" && pauseLock) pauseLock = { ...pauseLock, requestId: payload.requestId };
    await commands.send(payload);
    sent = true;
    // Only a snapshot fetched after the pause settled unlocks the table (see
    // refresh); if this refresh fails, the next successful poll does.
    if (kind === "pause" && pauseLock) pauseLock = { ...pauseLock, settledSeq: refreshSeq };
    selecting = false;
    await refresh();
    menuAfter = snapshot.state === "paused";
  } catch (e) {
    refocusStart = !!preparing && kind === "start";
    preparing = null;
    // A pause that is not stored (refused, or never sent because another
    // command is pending) is final; an unanswered one stays locked until
    // recovered, and so does one that succeeded but whose refresh failed.
    if (kind === "pause" && !sent && !storedPause(pauseLock)) pauseLock = null;
    showError(e);
    // Advice can depend on the state the failure left (#264), so pick it again
    // from the refreshed snapshot; a failed refresh leaves the same words.
    await refresh().catch(() => {});
    showError(e);
    showRefusedField(e);
  } finally {
    preparing = null;
    busy = false;
    render();
    // A rejected start returns to the untouched form with focus on the button
    // (only now is it enabled again). A settled pause focuses the menu's primary
    // only if the menu is still open: one the user dismissed while pausing stays
    // closed, and the menu button reopens it.
    if (refocusStart && !$("setup").hidden) $("start").focus();
    if (menuAfter && $("pause-dialog").open) openPauseMenu();
  }
}
// The server named the setup item it refused: show it in the form as a form check would. An item the
// form has no input for keeps the general sentence.
function showRefusedField(e) {
  if (e?.message !== "INVALID_SETUP" || typeof e.field !== "string") return;
  const input = markFieldError(e);
  if (!input) return;
  validationShown = true;
  input.closest("details")?.setAttribute("open", "");
}
function confirm(fn) {
  confirmation = fn;
  $("confirm-dialog").showModal();
}
// #288: an error-state exit that waives the review says so; every other confirmation
// shows the default message, restored whenever the dialog closes.
const CONFIRM_END_MESSAGE = $("confirm-message").textContent;
const CONFIRM_WAIVE_MESSAGE = "게임 결과는 그대로 확정됩니다. 종합 리뷰는 만들지 않으며, 이 게임의 리뷰를 다시 시도할 수 없습니다.";
function confirmExit(fn) {
  if (snapshot?.recoveryExit?.waivesReview) $("confirm-message").textContent = CONFIRM_WAIVE_MESSAGE;
  confirm(fn);
}
$("confirm-dialog").addEventListener("close", () => { $("confirm-message").textContent = CONFIRM_END_MESSAGE; });
$("confirm-yes").onclick = () => {
  $("confirm-dialog").close();
  const fn = confirmation;
  confirmation = null;
  fn?.();
};
$("confirm-no").onclick = () => {
  $("confirm-dialog").close();
  confirmation = null;
};
function chooseMode() {
  selecting = true;
  viewingRecord = false;
  $("pause-dialog").close();
  render();
  $("ai-count").focus();
}
$('interrupt-decision').onclick=async()=>{
  if(interruptBusy || !snapshot?.pendingDecision)return;
  const request={expectedGameId:snapshot.gameId,gameEpoch:snapshot.gameEpoch,decisionId:snapshot.pendingDecision.decisionId,generation:snapshot.pendingDecision.generation};
  interruptBusy=true;render();
  try {
    const result=await api('/api/app/interrupt-decision',{method:'POST',body:JSON.stringify(request),timeoutMs:30000});
    if(snapshot.gameId===request.expectedGameId)$('error').textContent=result.interrupted?'결정을 중단했습니다. 재시도하거나 게임을 종료할 수 있습니다.':'중단 완료를 확인하지 못했습니다. 현재 결정 상태를 확인하세요.';
    await refresh();
  } catch(error){showError(error);}
  finally {interruptBusy=false;render();}
};
function openPauseMenu() {
  if (!$("pause-dialog").open) $("pause-dialog").showModal();
  const primary = [$("resume"), $("retry-decision")].find((node) => !node.hidden && !node.disabled);
  primary?.focus();
}
// The menu opens at once; the pause command runs behind it (R3, design §8.1).
$("menu").onclick = () => {
  if (snapshot.state !== "playing" || pauseLock) { openPauseMenu(); return; }
  if (busy) return;
  // An earlier command is still being confirmed (the poll settles it); a pause
  // now would only be refused, so the table is not locked for it.
  if (commands.pending) { showError(new Error("COMMAND_PENDING")); return; }
  pauseLock = { gameId: snapshot.gameId, gameEpoch: snapshot.gameEpoch };
  render();
  openPauseMenu();
  void command("pause");
};
$("resume").onclick = () => command("resume");
$("retry-decision").onclick = () => command('retry-decision');
$("retry-fresh-session").onclick = () => $("fresh-session-dialog").showModal();
$("fresh-session-no").onclick = () => $("fresh-session-dialog").close();
$("fresh-session-yes").onclick = () => {
  $("fresh-session-dialog").close();
  if (snapshot.pendingDecision?.freshSessionAvailable) void command('retry-decision', undefined, {freshSession: true});
};
$("recover").onclick = () => command("resume");
$("restart").onclick = () => confirm(() => command("restart"));
$("end").onclick = () => confirm(() => command("end"));
$("modes").onclick = chooseMode;
$("result-modes").onclick = chooseMode;
$("result-restart").onclick = () => snapshot.state === 'error' ? confirmExit(() => command('restart')) : command('restart');
$("result-end").onclick = () => confirmExit(() => command('end'));
$("close-menu").onclick = () => $("pause-dialog").close();
$("back").onclick = () => {
  selecting = false;
  render();
  // A paused game goes back to its menu; a finished one to its result card,
  // where render() has attached the record again.
  if (snapshot.state === "paused") $("pause-dialog").showModal();
  else if (!$("review").hidden) $("review").focus();
};
form.onchange = () => {
  const mode = new FormData(form).get("mode");
  $("cash-fields").hidden = mode !== "cash-training";
  const chips = form.elements.cashStackUnit.value === "chips";
  $("cash-chip-field").hidden = !chips;
  $("cash-bb-field").hidden = chips;
  $("tournament-fields").hidden = mode !== "tournament";
  const byHands = form.elements.levelMode.value === "hands";
  $("level-minutes-field").hidden = byHands;
  $("level-every-field").hidden = !byHands;
  $("level-time-help").hidden = mode !== "tournament" || byHands;
  $("ante-percent-field").hidden = form.elements.ante.value !== "bb";
  $("payout-shares-field").hidden = form.elements.payouts.value !== "custom";
  $("tournament-rules-help").hidden = mode !== "tournament";
  updateSetupSummary();
};
const OPPONENT_HELP = {
  policy: "로컬 정책 AI가 즉시 결정해 가장 빨리 시작합니다. 상대의 행동 결정에는 외부 호출이 없습니다(코치·리뷰는 연결된 AI 모델을 씁니다). 이 정책의 리버 레이즈는 밸류 전용이라 블러프 레이즈가 없습니다. 실제 상대의 리버 레이즈에도 그렇다고 일반화하지 마세요.",
  llm: "LLM이 생각한 뒤 행동합니다. 결정마다 몇 초가 걸리고 판단 이유를 남깁니다. 블러프 빈도와 페르소나(성향)별 행동 빈도는 보정되지 않았으며, 실제 상대의 빈도로 읽으면 안 됩니다.",
  jev: "외부 API(TypeSafe AI)로 모든 AI 좌석을 움직입니다. 서버에 API 키가 필요하며, 각 AI의 자기 패와 공개 플레이 정보를 전송합니다.",
};
const PACE_LABELS = { instant: "즉시", fast: "빠름", normal: "보통", slow: "느림" };
function paintSeatDots(total) {
  const svg = $("seat-dots");
  const ns = "http://www.w3.org/2000/svg";
  const felt = document.createElementNS(ns, "ellipse");
  felt.setAttribute("class", "felt");
  for (const [key, value] of Object.entries({ cx: 60, cy: 32, rx: 44, ry: 20 })) felt.setAttribute(key, String(value));
  const seats = Array.from({ length: total }, (_, index) => {
    const angle = Math.PI / 2 + (index * 2 * Math.PI) / total;
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("class", index === 0 ? "seat me" : "seat");
    dot.setAttribute("cx", (60 + 54 * Math.cos(angle)).toFixed(1));
    dot.setAttribute("cy", (32 + 26 * Math.sin(angle)).toFixed(1));
    dot.setAttribute("r", "4.5");
    return dot;
  });
  svg.replaceChildren(felt, ...seats);
}
function setupFromForm() {
  const data = new FormData(form),
    setup = Object.fromEntries(
      [
        "mode",
        "blinds",
        "opponentRuntime",
        "hints",
        "dealBias",
        "showdownPolicy",
        "replayReveal",
        "pace",
      ].map((k) => [k, data.get(k)]),
    );
  if (data.get("resultHoldSec") !== null) setup.resultHoldSec = Number(data.get("resultHoldSec"));
  // The AI wait budget only exists for remote players; policy games use the
  // server defaults (and their hidden inputs can never block a start).
  const remote = data.get("opponentRuntime") !== "policy";
  for (const k of [
    ...(remote ? ["playerSoftMs", "playerHardMs"] : []),
    ...(roomIsLive()
      ? []
      : ["aiCount"]),
    ...(setup.mode === "cash-training"
      ? ["stackBb", "hands"]
      : ["stack", data.get("levelMode") === "hands" ? "levelEvery" : "levelMinutes"]),
  ])
    setup[k] = Number(data.get(k));
  if (roomIsLive()) {
    setup.totalSeats = roomSeatsOf();
    setup.hints = "off";
    setup.dealBias = "off";
  }
  if (setup.mode === "cash-training" && data.get("cashStackUnit") === "chips") {
    delete setup.stackBb;
    setup.stack = Number(data.get("cashStack"));
  }
  // Issue 406: a game without an ante, or winner-take-all, sends no key, so its setup is the
  // one it always was.
  if (setup.mode === "tournament") {
    if (data.get("ante") === "bb") Object.assign(setup, { ante: "bb", anteBbPercent: Number(data.get("anteBbPercent")) });
    const payouts = data.get("payouts");
    if (payouts === "custom") setup.payouts = payoutSharesOf(data.get("payoutShares"));
    else if (payouts && payouts !== "winner-take-all") setup.payouts = payouts;
  }
  for (const k of ["mirrorSelf", "exploitSelf"]) setup[k] = data.has(k);
  return setup;
}
// The seats a game started now would have: an open room's own count (a new tab on an open room
// still has its form's default, and the server seats the room's count), or the host and the AIs.
function roomSeatsOf() {
  return roomIsLive() ? snapshot.room.totalSeats : null;
}
// The AI seats an open room has left once its guests sit (null without a live room or a count).
function roomAiOf() {
  return roomIsLive() && Number.isInteger(snapshot.room.aiPreview) ? snapshot.room.aiPreview : null;
}
// The setup check the form shows: the shared one, plus the guests of a live room. The request carries
// the room's seat count and the server fills the guests in, so only here do they lower the AI seats.
function checkSetup(setup) {
  const checked = normalizeSetup(setup);
  const ai = roomAiOf();
  if (ai !== null && Number(checked.mirrorSelf) + Number(checked.exploitSelf) > ai)
    throw Object.assign(new Error("게임 설정을 확인하세요: mirrorSelf"), { code: "INVALID_SETUP", field: checked.mirrorSelf ? "mirrorSelf" : "exploitSelf" });
  return checked;
}
// "50, 30, 20" in percent, at most two decimals each, "%" after a number or not, as parts of
// 10000. Anything else gives an empty list, which the setup check refuses as payouts.
function payoutSharesOf(text) {
  const cells = String(text ?? "").replaceAll(" %", "%").split(/[\s,/]+/).filter(Boolean);
  return cells.every((cell) => /^\d{1,3}(\.\d{1,2})?%?$/.test(cell)) ? cells.map((cell) => Math.round(parseFloat(cell) * 100)) : [];
}
// Training preset (#351): one click fills existing fields so the game lands in the play report's
// comparable population (training/play-report.js yardstickKey): solo cash training against the local
// policy, six-handed at 100BB, no favourable deal and no derived seats, 50 hands at the fast pace.
// Nothing is stored and no server default changes. "Applied" is computed from the very setup the
// start button would send, so the two cannot differ; an open session room makes that setup name
// totalSeats (others may sit down), so the preset is then neither offered nor shown as applied.
const TRAINING_PRESET = Object.freeze({ mode: "cash-training", opponentRuntime: "policy", aiCount: 5, stackBb: 100, hands: 50,
  pace: "fast", showdownPolicy: "open", replayReveal: "all", dealBias: "off", mirrorSelf: false, exploitSelf: false });
function presetMatches() {
  if (roomIsLive()) return false;
  const setup = setupFromForm();
  return !Object.hasOwn(setup, "stack") && !Object.hasOwn(setup, "totalSeats")
    && Object.entries(TRAINING_PRESET).every(([key, value]) => setup[key] === value);
}
function applyTrainingPreset() {
  if (roomIsLive()) return;
  for (const radio of form.elements.namedItem("mode")) radio.checked = radio.value === TRAINING_PRESET.mode;
  // A chip stack would replace stackBb in the request.
  form.elements.cashStackUnit.value = "bb";
  for (const key of ["opponentRuntime", "aiCount", "stackBb", "hands", "pace", "showdownPolicy", "replayReveal", "dealBias"])
    form.elements[key].value = String(TRAINING_PRESET[key]);
  for (const key of ["mirrorSelf", "exploitSelf"]) form.elements[key].checked = TRAINING_PRESET[key];
  form.onchange();
}
function paintPreset() {
  const live = roomIsLive();
  const applied = presetMatches();
  const button = $("training-preset");
  button.disabled = live;
  button.setAttribute("aria-pressed", String(applied));
  button.textContent = applied ? "훈련 세션 설정 적용됨" : "훈련 세션으로 맞추기";
  $("training-preset-room").hidden = !live;
}
// Comparable-hand progress (#351), from the app's host-only GET /api/training-progress. Asked when the
// setup screen comes into view (not on every poll or render), one chain at a time; a pending answer
// (the scan is still running) is asked again while the screen stays, for longer than the route keeps
// its scan (60 s), so a scan that finishes is shown. A remote host page does not ask (the route is
// loopback-only); any failure, an older app service's 404 or an odd answer leaves no line.
const PROGRESS_RETRY_MS = 5000;
const PROGRESS_TRIES = 10;
let progressSeq = 0;
let progressTries = 0;
let progressTimer = null;
let setupShown = false;
function watchTrainingProgress() {
  const shown = !$("setup").hidden;
  if (shown && !setupShown) {
    progressTries = 0;
    void askTrainingProgress();
  } else if (!shown && setupShown) {
    // Leaving the setup screen ends the chain: no scheduled retry, no answer still on its way.
    clearTimeout(progressTimer);
    progressTimer = null;
    progressSeq += 1;
  }
  setupShown = shown;
}
async function askTrainingProgress() {
  clearTimeout(progressTimer);
  progressTimer = null;
  const seq = ++progressSeq;
  if (remoteHost) { paintTrainingProgress(null); return; }
  progressTries += 1;
  let answer = null;
  try { answer = await api("/api/training-progress", { timeoutMs: 10000 }); } catch { answer = null; }
  if (seq !== progressSeq) return;
  paintTrainingProgress(answer?.progress ?? null);
  if (answer?.pending === true && progressTries < PROGRESS_TRIES && !$("setup").hidden)
    progressTimer = setTimeout(() => { if (!$("setup").hidden) void askTrainingProgress(); }, PROGRESS_RETRY_MS);
}
function paintTrainingProgress(progress) {
  const line = typeof progress?.line === "string" ? progress.line.slice(0, 200) : "";
  $("training-progress").textContent = line;
  $("training-progress").hidden = !line;
}
// Whether a setup is a tournament whose decisions the reference chart does not cover: an ante, or prizes below first place.
const outOfReference = (setup) => setup.mode === "tournament"
  && (setup.ante === "bb" || (setup.payouts !== undefined && setup.payouts !== "winner-take-all" && !(Array.isArray(setup.payouts) && setup.payouts.length === 1)));
const PAYOUT_LABELS = { "sng-50-30-20": "50 / 30 / 20%", "mtt-ft-9": "파이널 테이블 9자리" };
function tournamentRulesText(setup) {
  // A tournament without an ante says so: the ante is what a new one starts with. (Before the first answer nothing is known of it.)
  const none = setup.mode === "tournament" && !form.elements.ante.disabled ? " · 앤티 없음" : "";
  const ante = setup.ante === "bb" ? ` · BB 앤티${setup.anteBbPercent === 100 ? "" : ` ${setup.anteBbPercent}%`}` : none;
  const payouts = Array.isArray(setup.payouts) ? `${setup.payouts.map((share) => share / 100).join(" / ")}%` : PAYOUT_LABELS[setup.payouts];
  return `${ante}${payouts ? ` · 상금 ${payouts}` : ""}`;
}
function updateSetupSummary() {
  paintPreset();
  $('llm-settings').hidden=form.elements.opponentRuntime.value==='policy';
  $('opponent-help').textContent=OPPONENT_HELP[form.elements.opponentRuntime.value] ?? '';
  const roomSeats=roomSeatsOf(), aiCount=Number($('ai-count').value);
  $('seats').textContent=roomSeats ? `호스트 포함 총 ${roomSeats}명 · 빈 자리는 AI` : `나 1명 + AI ${aiCount}명 = 총 ${aiCount+1}명`;
  paintSeatDots(roomSeats ?? aiCount+1);
  $('llm-budget-help').textContent=`알림 ${Number(form.elements.playerSoftMs.value)/1000}초 · 호출 최대 ${Number(form.elements.playerHardMs.value)/60000}분`;
  try {
    const setup=checkSetup(setupFromForm());
    const bb=Number(setup.blinds.split('/')[1]);
    const amount=formatAmount(setup.stack??setup.stackBb*bb,bb);
    const rules=tournamentRulesText(setup);
    $('setup-summary').textContent=`${setup.mode==='cash-training'?'캐시 트레이닝':'토너먼트'} · ${{policy:'로컬 정책',llm:'LLM',jev:'JEV'}[setup.opponentRuntime]} · 총 ${setup.aiCount+1}명 · ${amount.primary} / ${amount.secondary} · ${setup.blinds} 칩${setup.hands?` · ${setup.hands}핸드`:''}${rules}`;
    $('setup-assistance').textContent=[setup.dealBias!=='off'?'유리한 딜 · 평가 제외':null,setup.hints==='on'?`행동 전 힌트 켬${outOfReference(setup)?'(이 게임에는 나오지 않음)':''}`:null,setup.showdownPolicy==='open'?'쇼다운 모두 공개':null,setup.replayReveal==='all'?'복기 카드 모두 공개':null].filter(Boolean).join(' · ');
    const levels=setup.levelMinutes?` · 레벨당 ${setup.levelMinutes}분`:setup.levelEvery?` · ${setup.levelEvery}핸드마다 레벨업`:'';
    $('details-value').textContent=`${setup.blinds} · ${amount.primary}${setup.hands?` · ${setup.hands}핸드`:''}${levels}${rules} · ${PACE_LABELS[setup.pace] ?? ''} · 결과 ${setup.resultHoldSec ? `${setup.resultHoldSec}초` : '대기 없음'}`;
    if (validationShown) markFieldError(null);
    if ($('error').dataset.kind === 'setup') { $('error').textContent=''; $('error').dataset.kind=''; }
  } catch(e) {if (validationShown) markFieldError(e);$('setup-summary').textContent=`설정 확인 필요 · ${fieldErrorText(e.field) ?? '입력값을 확인하세요.'}`;$('details-value').textContent='설정 확인 필요';$('setup-assistance').textContent='유효한 설정을 입력하면 시작 전 요약을 확인할 수 있습니다.';}
}
// What a field's error says. Blinds that only the ante rules out (it was on from the start, not by the user's choice) say how to
// keep them: that is told when the same setup without the ante passes, and of no other blinds.
function fieldErrorText(field) {
  if (field === 'blinds') {
    const { ante, anteBbPercent, ...without } = setupFromForm();
    if (ante === 'bb') {
      try {
        checkSetup(without);
        return "BB 앤티를 쓰면 작은 블라인드는 큰 블라인드의 절반 이하여야 합니다. 상세 설정에서 앤티를 '없음'으로 바꾸면 이 블라인드를 쓸 수 있습니다.";
      } catch { /* not the ante alone */ }
    }
  }
  return FIELD_ERRORS[field];
}
const FIELD_ERRORS = {
  blinds: '블라인드는 "작은 블라인드/큰 블라인드" 숫자로 입력하세요. 예: 25/50. BB 앤티를 쓰면 작은 블라인드는 큰 블라인드의 절반 이하여야 합니다.',
  stackBb: '시작 스택(BB)을 확인하세요.',
  stack: '시작 스택(칩)을 확인하세요.',
  hands: '핸드 수를 확인하세요.',
  levelEvery: '블라인드 상승 주기를 확인하세요.',
  levelMinutes: '블라인드 상승 시간(1~60분)을 확인하세요.',
  resultHoldSec: '핸드 결과 표시 시간을 확인하세요.',
  anteBbPercent: '앤티 크기는 BB의 10~100% 정수로 입력하세요.',
  payouts: '상금 구조를 확인하세요. 직접 입력은 1위부터 적고 아래 순위가 위 순위보다 클 수 없으며 합이 100%여야 하고, 상금 자리는 총 인원보다 많을 수 없습니다. 50 / 30 / 20%는 3명, 9자리는 9명부터 고를 수 있습니다.',
  aiCount: 'AI 플레이어 수를 확인하세요.',
  totalSeats: '총 인원을 확인하세요.',
  mirrorSelf: '내 성향 상대 두 종류를 함께 쓰려면 AI가 2명 이상이어야 합니다.',
  exploitSelf: '내 성향 상대 두 종류를 함께 쓰려면 AI가 2명 이상이어야 합니다.',
  'playerSoftMs/playerHardMs': '대기 시간은 1 이상의 정수(ms)이고, 최대 대기는 알림보다 길며 3,600,000ms(1시간) 이하여야 합니다.',
};
function fieldInputs(field) {
  // The total-chips check reports "stack" even when the stack was entered in BB.
  if (field === 'stack' && new FormData(form).get('mode') === 'cash-training') {
    return [form.elements.cashStackUnit.value === 'chips' ? form.elements.cashStack : form.elements.stackBb];
  }
  if (field === 'payouts' && form.elements.payouts.value === 'custom') return [form.elements.payoutShares];
  // A pair error ("playerSoftMs/playerHardMs") marks both inputs, focusing the first.
  return String(field).split('/').map((name) => form.elements.namedItem(name) ?? (name === 'totalSeats' ? $('total-seats') : null))
    .filter((input) => input && typeof input.setAttribute === 'function');
}
/** Shows the failing field inline (aria-invalid + message). Returns the input. */
function markFieldError(error) {
  for (const node of document.querySelectorAll('#setup-form [aria-invalid="true"]')) {
    node.removeAttribute('aria-invalid');
    node.removeAttribute('aria-describedby');
  }
  for (const node of document.querySelectorAll('#setup-form .field-error')) node.remove();
  const inputs = error?.field ? fieldInputs(error.field) : [];
  if (!inputs.length) return null;
  const message = document.createElement('p');
  message.className = 'ui-error field-error';
  message.id = `field-error-${String(error.field).replace(/[^a-zA-Z]/g, '-')}`;
  message.textContent = fieldErrorText(error.field) ?? '이 값을 확인하세요.';
  const last = inputs.at(-1);
  (last.closest('.ui-field, .ui-check') ?? last.parentElement).append(message);
  for (const input of inputs) {
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', message.id);
  }
  return inputs[0];
}
form.addEventListener('input',updateSetupSummary);
// The ante and its size are held until the first answer says what a tournament starts with (nothing can be started before it
// either): choosing again what a select already shows fires no event, so a choice made earlier could not be told from none. (A
// browser that goes back to this page may put an earlier choice into the select, which shows the size: it is held too.)
form.elements.ante.disabled=true;
form.elements.anteBbPercent.disabled=true;
{ const help=$('ante-default-help'); if(help) help.textContent='새 토너먼트의 기본은 BB 앤티(BB의 100%)입니다. '; }
$("training-preset").onclick = applyTrainingPreset;
form.onsubmit = (e) => {
  e.preventDefault();
  const setup=setupFromForm();
  try{checkSetup(setup);}catch(error){
    validationShown=true;showError(error);
    const input=markFieldError(error);
    if(input){input.closest('details')?.setAttribute('open','');input.focus();}
    else form.querySelector('details').open=true;
    return;
  }
  if (snapshot.state === "paused")
    confirm(() => command("replace-current", setup));
  else command("start", setup);
};
$("review").onclick = () => {
  viewingRecord = true;
  $("table").inert = false;
  $("game").hidden = false;
  document.body.classList.add('has-game');
  // Without an epoch (#486) the next poll attaches the record.
  if(snapshot.gameEpoch && (frameId!==snapshot.gameId || !$("table").getAttribute('src'))) {
    frameId=snapshot.gameId;
    $("table").src=`/table?${new URLSearchParams({appGame:snapshot.gameId,epoch:snapshot.gameEpoch,terminal:'1'})}`;
  }
};
// The study service is loopback-only; a remote host signs out from the help menu instead.
if (remoteHost) {
  $("study").hidden = true;
  $("logout").hidden = false;
  $("logout").onclick = async () => {
    // From the click on, a refused request in this tab (the poll, the table iframe) is this logout.
    markLogoutStarted();
    try {
      await fetch("/api/host/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${sessionStorage.getItem(HOST_TOKEN_KEY) ?? ""}` },
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      /* the session ends with this tab either way */
    }
    sessionStorage.removeItem(HOST_TOKEN_KEY);
    location.replace(loginPath());
  };
}
// #446: the study service's version notice, in a place of its own beside the study button (`paintNotices()` repaints its list
// whole, so a notice kept there would be lost). Facts only: that the running service's code differs from the disk's, what a
// restart does, and - once a restart is refused because a measured run is open - that it is, before the user decides again.
// The instance the notice was raised for is the one every click names; it is never replaced by a newer one.
const STUDY_TEXT = {
  stale: "실행 중인 학습 서비스의 코드가 지금 디스크의 코드와 다릅니다. 다시 시작하면 디스크의 코드로 뜹니다. 다시 시작한 뒤에도 진행 중인 게임의 테이블 링크는 재시작 전 학습실 주소를 가리킬 수 있습니다. 로비의 학습 단추는 현재 주소를 확인합니다.",
  open: "측정 실행이 열려 있습니다. 다시 시작하면 열린 학습 창의 연결이 끊기고 풀이 중인 계산이 멈춥니다. 기록은 디스크에 남습니다.",
  unknown: "측정 실행이 열려 있는지 확인하지 못했습니다. 다시 시작하면 열린 학습 창의 연결이 끊기고 풀이 중인 계산이 멈출 수 있습니다.",
  release: "학습 서비스가 드릴 잠금을 놓지 못했습니다. 학습 서비스를 다시 시작하면 풀립니다.",
  gone: "그 사이 학습 서비스가 바뀌었습니다. 학습 단추로 다시 확인해 주세요.",
  done: "학습 서비스를 다시 시작했습니다.",
};
let studyVersion = null; // { instanceId, step: "stale" | "open" | "unknown" | "release" | "gone" | "done", busy }
function paintStudyVersion() {
  const box = $("study-version");
  // A page whose markup does not have the notice (an older lobby.html served for a moment during an update) shows none.
  if (!box) return;
  if (!studyVersion) { box.hidden = true; return; }
  const { step, busy } = studyVersion;
  box.hidden = false;
  $("study-version-text").textContent = STUDY_TEXT[step];
  const restart = $("study-restart"), cancel = $("study-restart-cancel");
  restart.hidden = step === "gone" || step === "done";
  restart.textContent = step === "stale" ? "다시 시작" : "그래도 다시 시작";
  restart.disabled = busy === true;
  cancel.hidden = step === "stale" || step === "gone" || step === "done";
  cancel.disabled = busy === true;
}
function noteStudyVersion(version) {
  // A restart that is being answered stays what it is until its answer comes: opening the study room meanwhile does not
  // reset it (a second click would send a second request).
  if (studyVersion?.busy) return;
  studyVersion = version?.state === "stale" && typeof version.instanceId === "string"
    ? { instanceId: version.instanceId, step: "stale", busy: false }
    : null;
  paintStudyVersion();
}
async function restartStudy(confirmOpenRun) {
  if (!studyVersion || studyVersion.busy) return;
  const target = studyVersion;
  target.busy = true;
  paintStudyVersion();
  try {
    // Inspect, stop and ensure each have a budget of their own (minutes on Windows); this waits for all of them.
    const result = await api("/api/study/restart", {
      method: "POST",
      body: JSON.stringify({ expectedInstanceId: target.instanceId, ...(confirmOpenRun ? { confirmOpenRun: true } : {}) }),
      timeoutMs: 300000,
    });
    studyVersion = result.version?.state === "stale" && typeof result.version.instanceId === "string"
      ? { instanceId: result.version.instanceId, step: "stale", busy: false }
      : { instanceId: target.instanceId, step: "done", busy: false };
    paintStudyVersion();
  } catch (e) {
    target.busy = false;
    if (e.message === "OPEN_RUN") target.step = e.measuredRunOpen === true ? "open" : "unknown";
    else if (e.message === "STUDY_RESTART_RELEASE_FAILED") target.step = "release";
    else if (e.message === "STALE_SERVICE" || e.message === "UNVERSIONED_SERVICE") target.step = "gone";
    else showError(e);
    paintStudyVersion();
  }
}
if ($("study-restart")) $("study-restart").onclick = () => restartStudy(studyVersion?.step !== "stale");
if ($("study-restart-cancel")) $("study-restart-cancel").onclick = () => {
  if (!studyVersion || studyVersion.busy) return;
  studyVersion.step = "stale";
  paintStudyVersion();
};
$("study").onclick = async () => {
  const tab = window.open("about:blank", "_blank");
  try {
    // `/api/study`는 요청 안에서 ensureStudyService를 끝까지 돈다. 콜드 기동은
    // 서버 쪽 COLD_START_MS(POSIX 60s, Windows 120s)까지 쓸 수 있고, Windows는
    // attach 경로조차 ACL 증명이 동기 PowerShell 자식이라 27–35s가 걸린 실측이
    // 있다. 10s 기본값은 그 일을 항상 중도 포기해 빈 탭만 닫았다.
    const result = await api("/api/study", { method: "POST", timeoutMs: 150000 });
    // An answer without a `version` (an app that does not say) leaves the notice, if any, as it was cleared: nothing is claimed.
    noteStudyVersion(result.version);
    if (tab) {
      tab.opener = null;
      tab.location = result.url;
    } else throw new Error("학습 창을 열려면 팝업을 허용하세요.");
  } catch (e) {
    tab?.close();
    showError(e);
  }
};
for(const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('close',syncTableInert);
new MutationObserver(syncTableInert).observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});
form.onchange();
await refresh().catch(showError);
async function recoverCommand() {
  if (busy || !commands.pending) return;
  const stored = commands.pendingCommand;
  // A pause stored before a reload keeps the table locked until it is settled.
  if (stored?.kind === "pause" && !pauseLock && snapshot?.gameId && stored.expectedGameId === snapshot.gameId) {
    pauseLock = { gameId: snapshot.gameId, gameEpoch: snapshot.gameEpoch, requestId: stored.requestId };
  }
  busy = true;
  render();
  let settled = false;
  try {
    await commands.recover();
    settled = true;
    if (stored?.kind === "pause" && pauseLock) pauseLock = { ...pauseLock, settledSeq: refreshSeq };
    // The settled command picks the screen, even when no snapshot was applied
    // before it (a receipt that already reads settled polls nothing): the
    // landing decision (#286) must not send its result back to the lobby.
    landingDecided = true;
    selecting = false;
    $("error").textContent = "";
    await refresh();
  } catch (e) {
    showError(e);
  } finally {
    // A lock whose pause is no longer stored and did not settle here (refused,
    // or never sent) unlocks at once; a settled one waits for a later snapshot,
    // an unanswered one stays locked.
    const settledHere = settled && stored?.kind === "pause";
    if (pauseLock && pauseLock.settledSeq === undefined && !settledHere && !storedPause(pauseLock)) pauseLock = null;
    busy = false;
    render();
    // Focus the menu's primary only if the menu is open; recovery never
    // reopens a menu the user closed.
    if (snapshot?.state === "paused" && $("pause-dialog").open) openPauseMenu();
  }
}
async function roomOp(op, extra = {}) {
  const result=await api("/api/room", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op, ...extra }),
  });
  await refresh();
  return result;
}
$("room-open")?.addEventListener("click", async () => {
  // A room option, chosen once: the server stores it only for "public" and refuses a change.
  const spectatorCards = spectatorCardsChoice($("spectator-cards")?.value);
  const opened = await roomOp("open", {
    hostName: $("host-name")?.value || "호스트",
    totalSeats: Number($("total-seats")?.value || 6),
    actionTimeoutSec: Number($("action-timeout")?.value || 60),
    spectatorCards,
  });
  // An app service still running an older version ignores the choice and opens an all-cards room:
  // never leave such a room open when the host asked for public cards only.
  if (spectatorCards === "public" && opened?.spectatorCards !== "public") {
    await roomOp("close");
    $("error").dataset.kind = "";
    $("error").textContent = "실행 중인 앱이 이 선택을 아직 지원하지 않습니다. 앱을 다시 시작한 뒤 세션을 열어 주세요.";
  }
});
$("room-rotate")?.addEventListener("click", () => roomOp("rotate-code"));
$("live-room-rotate")?.addEventListener("click", () => roomOp("rotate-code").catch(showError));
$("room-close")?.addEventListener("click", () => roomOp("close"));
$("join-copy").addEventListener("click", async () => {
  const link = snapshot?.room?.links?.[0];
  if (!link) return;
  const result = await copyText(link, { fallback: $("join-copy-fallback") });
  $("join-copy-status").textContent = result === "copied" ? "링크를 복사했어요." : result === "selected" ? "선택된 링크를 복사해 전달하세요." : "복사하지 못했어요. 위 링크를 직접 전달하세요.";
});
await recoverCommand();
setInterval(() => {
  if (!busy)
    void (commands.pending ? recoverCommand() : refresh().catch(error=>{if(++refreshFailures>=3){$("status").textContent="로비 재접속 중…";showError(error);}}));
}, 1000);
