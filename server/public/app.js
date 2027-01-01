import {equityText,finalScreen,payoutText,rankLabel,shareText} from './final-summary.js';
import {paintFinalPanel} from './final-panel.js';
import {appGameId, appEpoch, appFetch as transportFetch, eventStream, recoverFinalSnapshot, participantMode, authToken} from './app-transport.js';
import { HOST_TOKEN_KEY, goToLogin, isRemoteHostPage, reloadWhenRestored } from './remote-host.js';
// A remote host table (password session) whose session ended signs in again; the local table keeps
// its service-token flow and the participant page its own.
const remoteHostTable = Boolean(appGameId) && !participantMode && isRemoteHostPage();
if (remoteHostTable && window.top === window) reloadWhenRestored();
function remoteSessionLost() {
  if (!remoteHostTable) return false;
  sessionStorage.removeItem(HOST_TOKEN_KEY);
  goToLogin({ expired: true });
  return true;
}
async function appFetch(endpoint, options) {
  const response = await transportFetch(endpoint, options);
  if (response.status === 401) remoteSessionLost();
  return response;
}
// A remote table opened without a session (a new tab) signs in instead of showing a link error.
if (remoteHostTable && !authToken()) goToLogin();
import { createHintState, formatHint, hintPotPercent } from './hint-format.js';
import { applyTrainingAnnotation, excludedFromAssessment, formatTrainingCard, mergeTrainingItems, verifyTrainingDetail } from './training-format.js';
import { QUIZ_NOTE, paintQuiz, quizAnswerErrorText, quizCandidates, quizErrorText, quizNeedsReopen, quizQuestions, quizRequest } from './review-quiz.js';
import { formatReplay, actionVerbs } from './replay-format.js';
import { buildReplaySteps, replaySeatOrder } from './replay-model.js';
import { mountReplayer } from './replayer.js';
import { createReplayController } from './replay-controller.js';
import { anteOf, createProjector } from './replay-perspective.js';
import { helpButton } from './help-panel.js';
import { createOnboarding, PARTICIPANT_ONBOARDING_STEPS } from './onboarding.js';
import { DISPLAY_KEYS, currentDisplaySettings, saveDisplaySetting } from './display-settings.js';

import { decisionAid, decisionAidText, heroHandLabel } from './decision-aid.js';
import { compactLayout, onCompactChange } from './layout-mode.js';
import { compareGuesses, GUESS_CHOICES, hudLine, readOpponentNotes, saveOpponentNote } from './opponent-notes.js';
import { levelSecondsLeft, formatLevelSeconds, clampRaiseTo, snapRaiseTo, stepRaiseTo, potRaiseTo, bbRaiseTo, defaultRaiseTo, reviewDismissalAfterUpdate, studyLink, bigDecision, formatTurnDeadline, formatNarration, retainTurnDeadline, serverClockOffset, primaryVerb, PRIMARY_VERB_LABEL } from './table-controls.js';
import { createActionController, formatActionNotice } from './action-controller.js';
import {formatAmount, formatSignedAmount, readPreference} from './chip-format.js';
import {seatPresentation, participantSummary, mobileSeatSlot, blindPositions, ovalPoint, viewerId, isSpectating, lastActionsBySeat} from './seat-format.js';
import {aggregatePot, showPotBreakdown, logBlindContexts} from './table-presentation.js';
import {createAmountEditor} from './amount-editor.js';
import {createDialogController} from './dialog-controller.js';
import {captureHandPrior, updateHandResult, handResultFrame, trackLatestResult, finalResultHolding} from './hand-result.js';
import {renderHandResultCard} from './hand-result-view.js';
import {createShellEmbed} from './shell-embed.js';
import {renderCard, renderMiniCard} from './card-render.js';
import {diffViews, createMotionPlayer} from './motion.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SUIT = {
  s: { id: 'suit-s', name: '스페이드', red: false },
  h: { id: 'suit-h', name: '하트', red: true },
  d: { id: 'suit-d', name: '다이아몬드', red: true },
  c: { id: 'suit-c', name: '클럽', red: false },
};
const STREET = { preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버' };
const ACTION = { fold: '폴드', check: '체크', call: '콜', bet: '벳', raise: '레이즈' };

// Inside the host lobby the parent header shows hand, blinds, net and connection
// once it answers the handshake; until then (or without a parent) this page keeps
// its own top bar.
const shellEmbed = createShellEmbed({
  gameId: appGameId,
  gameEpoch: appEpoch,
  onReady: () => document.body.classList.add('embedded'),
});
let shellConn = 'retry';
let shellRetries = 0;
const ui = { sessionEnded: false, handResult: null, lastHandResult: null, resultHold: null, levelClock: null, handPrior: null, turnDeadline: null, hint: null, view: null, log: [], coach: [], training: [], trainingAnnotations: [], review: undefined, handReplays: Object.create(null) };
let serverOffsetMs = 0;
let announcedDeadline = null;
let renderedDeadlineKey = null;
let thinkingTurn = null;
let skipHiddenForHand = null;
// The game's last hand this viewer chose to leave for the final result ("결과 보기"),
// and whether the final screen was last painted as waiting on that hand.
let finalRevealedHand = null, finalHeld = false;
let pendingAction = true;
let revisionAtHintClear=-1;
const hintState=createHintState();
const hintRequests=new WeakMap();
function hideHint(decisionId=ui.view?.legal?.decisionId) {revisionAtHintClear=typeof revision==='number'?revision:0;hintState.invalidate(decisionId);ui.hint=null;paintHint();}
function paintHint() {
  const card=$('pre-action-hint');if(!card)return;
  const formatted=formatHint(ui.hint);card.hidden=!formatted;card.replaceChildren();if(!formatted)return;
  const title=document.createElement('strong');title.textContent=formatted.title;card.append(title);
  const lines=[...formatted.lines];
  const pot=ui.view?.legal?.potTotal;
  const percent=hintPotPercent(ui.hint,pot);
  if(percent!==null)lines.push(`콜 후 팟 대비 추가 레이즈 ${percent.toFixed(1)}%`);
  if(formatted.source)lines.push(formatted.source);
  for(const text of lines){const row=document.createElement('div');row.textContent=text;card.append(row);}
}
let actionController = null;
let selectedTab = 'log';
const unread = { coach: 0, training: 0 };
const detailCache = new Map();
const detailLoading = new Set();
const detailErrors = new Set();
let authenticatedStudyUrl = null;
let raiseTo = 0;
let lastDecisionId = null;
let displayUnit = readPreference();
const amountEditor = createAmountEditor();

const $ = (id) => document.getElementById(id);
if (participantMode) {
  for (const id of ['tab-coach', 'tab-training', 'panel-coach', 'panel-training', 'study-open']) {
    const node = $(id);
    if (node) node.hidden = true;
  }
  const intent = $('intent-note');
  if (intent) {
    intent.hidden = true;
    intent.closest('.intent-note-wrap')?.setAttribute('hidden', '');
  }
  document.body.classList.add('participant-mode');
}
// "5,000 칩으로" / "100 BB로": the particle follows the unit's final sound.
const withParticle = (amount) => `${amount}${/칩$/.test(amount) ? '으로' : '로'}`;
// The cash reset line lives in the result strip; hold it across strip rebuilds.
const cashResetNote = $('cash-reset-note');
// Decorative motion: off for reduced-motion users and the "reduce" display setting.
const motion = createMotionPlayer({ enabled: () => !matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.dataset.motion !== 'reduce' });
let motionInput = { source: 'snapshot', contiguous: false };
let motionFrame = null;
let awardBaseline = null;
// Inside paint() the award waits for paint's own motion.play() (which ends
// running motion first); the 250ms result repaint plays it at once.
let painting = false;
let pendingAward = null;
// Set while a same-revision snapshot repaints: nothing moved, so nothing is cancelled.
let keepingMotion = false;
function playAwardSoon(playerIds) {
  if (painting) pendingAward = playerIds;
  else motion.playAward(playerIds, { table: $('table') });
}
// First-turn guide: a card at the top of the side panel, outlines only.
const onboarding = createOnboarding({
  steps: participantMode ? PARTICIPANT_ONBOARDING_STEPS : undefined,
  container: () => document.querySelector('aside.side'),
  targets: {
    seat: () => document.querySelector('.seat.is-hero .plate'),
    actions: () => $('action-bar'),
    side: () => (compactLayout() ? $('side-open') : document.querySelector('.side .tabs')),
  },
});
const dialogs = createDialogController(document, () => {
  if(openReplayHandNo != null && $('replay-overlay').hidden)openReplayHandNo=null;
  queueMicrotask(()=>paintReview(ui.view));
});
let selectedSeatId = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function svgUse(id, className) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', id === 'chip' ? '0 0 20 20' : '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatChip(n) {
  return Number(n).toLocaleString('ko-KR');
}

function amountText(value, bb = ui.view?.blinds?.[1], signed = false) {
  const parts = signed ? formatSignedAmount(value, bb, displayUnit) : formatAmount(value, bb, displayUnit);
  return [parts.primary, parts.secondary === 'BB 기준 없음' ? '' : parts.secondary].filter(Boolean).join(' / ');
}
function amountNode(value, bb = ui.view?.blinds?.[1], className = '') {
  const parts = formatAmount(value, bb, displayUnit);
  const node = el('span', `amount-pair ${className}`);
  node.append(el('span', 'amount-primary', parts.primary), el('span', 'amount-secondary', parts.secondary));
  return node;
}

function formatCard(code) {
  if (!code || typeof code !== 'string' || code.length < 2) {
    return { rank: '?', suit: null, red: false };
  }
  const rankRaw = code.slice(0, -1);
  const suit = SUIT[code.slice(-1)] ?? null;
  return {
    rank: rankRaw === 'T' ? '10' : rankRaw,
    suit,
    red: Boolean(suit?.red),
  };
}

function cardLabel(parsed) {
  return `${parsed.rank} ${parsed.suit?.name ?? ''}`.trim();
}

// One renderer for every card surface (card-render.js): suit classes drive the
// four-/two-colour deck preference through design tokens.
function cardNode(code, options = {}) {
  return renderCard(code, options);
}

function miniCard(code) {
  return renderMiniCard(code);
}

function playerName(playerId) {
  if (playerId === viewerId(ui.view)) return '나';
  const seat = ui.view?.seats?.find((s) => s.playerId === playerId);
  return seat?.name ?? playerId ?? '';
}

function revealedCards() {
  const map = {};
  const mucks = new Set();
  let matching = false;
  for (const item of ui.log) {
    if (item.type === 'hand_start') {
      matching = item.handNo === ui.view?.handNo;
      for (const key of Object.keys(map)) delete map[key];
      mucks.clear();
    }
    if (matching && item.type === 'showdown') {
      for (const reveal of item.reveals ?? []) map[reveal.playerId] = reveal;
      for (const pid of item.mucks ?? []) mucks.add(pid);
    }
  }
  return { map, mucks };
}

function myBetOf(view) {
  const seat = view?.seats?.find((s) => s.playerId === viewerId(view));
  return seat?.bet ?? 0;
}

function handsUntilLevel(view) {
  const every = view?.levelEvery;
  if (!every || !view.handNo) return null;
  return every - ((view.handNo - 1) % every);
}

// A timed tournament's level clock, in whole seconds (null for other games).
function levelSecondsOf(view) {
  if (!ui.levelClock || view?.mode === 'cash-training' || view?.gameOver) return null;
  return levelSecondsLeft(ui.levelClock, Date.now() + serverOffsetMs);
}

function setConn(on, text = null) {
  if(!on)hideHint();
  const box = $('conn');
  $('conn-text').textContent = text ?? (on ? '연결됨' : '재접속 중…');
  box.classList.toggle('on', on);
  box.classList.toggle('off', !on);
  shellConn = on ? 'on' : ui.sessionEnded ? 'ended' : 'retry';
  if (on) shellRetries = 0;
  shellEmbed.send(shellContext(ui.view));
}

/** Public header context for the lobby shell: no cards, decisions or tokens,
 * and the session net only for the viewer's own seat. */
function shellContext(view) {
  const cash = view?.mode === 'cash-training';
  const net = view?.sessionNet?.[viewerId(view)];
  return {
    handNo: Number.isSafeInteger(view?.handNo) ? view.handNo : null,
    handLimit: Number.isSafeInteger(view?.handLimit) ? view.handLimit : null,
    level: view && !cash && Number.isSafeInteger(view.level) ? view.level + 1 : null,
    blinds: Array.isArray(view?.blinds) && view.blinds.length === 2 ? [view.blinds[0], view.blinds[1]] : null,
    ante: view?.ante ?? null,
    levelLeft: view && !cash ? handsUntilLevel(view) : null,
    levelSecondsLeft: view && !cash ? levelSecondsOf(view) : null,
    sessionNet: cash && !isSpectating(view) && Number.isSafeInteger(net) ? net : null,
    conn: ui.sessionEnded ? 'ended' : shellConn,
    retryCount: shellRetries,
    gameOver: view?.gameOver === true,
    handInProgress: view?.handInProgress !== false,
    mode: view?.mode ?? null,
  };
}

function showBootError(text) {
  $('boot-error-text').textContent = text;
  $('boot-error').hidden = false;
}

// In place: a press that starts on the amount text keeps its target when the
// field's blur or a repaint relabels the button — Chrome sends no click once the
// pressed node has left the document (#329). The first paint (index.html's plain
// text) builds the nodes.
function setBtnLabel(btn, label, amount) {
  const bb = ui.view?.blinds?.[1];
  const [text, pair, extra] = btn.childNodes;
  const [primary, secondary, more] = pair?.children ?? [];
  if (extra || more || !secondary || text?.nodeType !== Node.TEXT_NODE || !pair.classList.contains('amount-pair')) {
    btn.replaceChildren(document.createTextNode(`${label} `), amountNode(amount, bb, 'num'));
    return;
  }
  const parts = formatAmount(amount, bb, displayUnit);
  if (text.data !== `${label} `) text.data = `${label} `;
  if (primary.textContent !== parts.primary) primary.textContent = parts.primary;
  if (secondary.textContent !== parts.secondary) secondary.textContent = parts.secondary;
}

// Host HUD (D13): the engine's public-observation counts, the same the AI
// players read, fetched from the host-only route once per completed hand.
let hud=null,hudKey=null,report=null,insightGeneration=0,insightLoaded=null,insightRetryAt=0,insightRetryKey=null,insightRetries=0;
const hudShown=()=>!participantMode&&!!appGameId&&currentDisplaySettings().hud!=='off';
// A tournament's places, prizes and equities come with the HUD (issue 406); hiding the
// opponents' statistics does not hide them. A tournament's view names no mode.
const hudWanted=(view)=>hudShown()||(!participantMode&&!!appGameId&&view?.mode!=='cash-training');
// A HUD is read at one moment of the game: its equities hold while the table shows that hand and
// phase, and until the next one is read there are none. The payout structure stays, and so do the
// places of the seats this view has out: a HUD read ahead of the view may know of more.
const basisOf=(view)=>view.handInProgress?'hand-start':view.result==='abort'?'last-hand':'settled';
const hudFits=(view)=>hud?.handNo===view?.handNo&&[null,basisOf(view)].includes(hud.tournament.basis);
const standings=(view)=>{
  const prizes=participantMode?null:hud?.tournament??null;
  if(!prizes||hudFits(view))return prizes;
  const out=new Set((view?.seats??[]).filter(seat=>seat.out).map(seat=>seat.playerId));
  return {...prizes,basis:null,seats:[],placements:prizes.placements.filter(row=>out.has(row.playerId))};
};
// HUD and the process report refresh once per hand boundary (host only). Only
// the latest request may paint; a failed one is retried by a later paint, and by a timer a few
// times, for a finished game whose page is not painted again.
async function loadInsights(view) {
  if(participantMode||!appGameId||!view)return;
  const key=`${view.handNo}:${view.handInProgress}:${view.gameOver}:${hudShown()}`;
  if(key===insightLoaded||key===hudKey||(key===insightRetryKey&&Date.now()<insightRetryAt))return;
  hudKey=key;
  const generation=++insightGeneration;
  const fetchJson=async(endpoint)=>{
    try {
      const response=await appFetch(endpoint,{signal:AbortSignal.timeout(8000)});
      return response.ok?await response.json():null;
    } catch {return null;}
  };
  // The HUD is painted when it arrives: the report reads every hand and may take longer.
  const paintHud=(body)=>{
    if(generation!==insightGeneration||!Array.isArray(body?.players))return false;
    hud=body;paintParticipants(ui.view);paintReview(ui.view);
    return !hud.tournament||hudFits(ui.view);
  };
  const [hudOk,reportBody]=await Promise.all([hudWanted(view)?fetchJson('hud').then(paintHud):true,fetchJson('report')]);
  if(generation!==insightGeneration)return;
  hudKey=null;
  if(Array.isArray(reportBody?.checks)){report=reportBody;paintReport();paintReview(ui.view);if(openReplayHandNo!==null)paintReplay();}
  if(hudOk&&Array.isArray(reportBody?.checks))insightLoaded=key;
  else {
    if(key!==insightRetryKey)insightRetries=0;
    insightRetryKey=key;insightRetryAt=Date.now()+5000;
    if(insightRetries++<3)setTimeout(()=>{if(insightRetryKey===key){insightRetryAt=0;void loadInsights(ui.view);}},5000);
  }
}
function paintReport() {
  const box=$('process-report');
  if(!box||!report||!report.hands){if(box)box.hidden=true;return;}
  const signature=JSON.stringify(report);
  if(box._signature===signature)return;
  box._signature=signature;box.hidden=false;
  const list=el('ul','process-report-list');
  for(const line of report.checks)list.append(el('li','',line.replace(/^-\s*/,'')));
  if(!report.checks.length)list.append(el('li','','눈에 띄는 과정 점검 항목이 없습니다.'));
  box.replaceChildren(el('h2','',`지금까지 점검 (엔진 계산 · 완료 ${report.hands}핸드)`),list);
}
let coachToastTimer=null;
function showCoachToast(handNo) {
  const toast=$('coach-toast');
  if(!toast||participantMode)return;
  $('coach-toast-text').textContent=`핸드 ${handNo} 코치 노트가 도착했습니다.`;
  toast.hidden=false;
  clearTimeout(coachToastTimer);
  coachToastTimer=setTimeout(()=>{toast.hidden=true;},8000);
}
const hudRow=(playerId)=>hudShown()?hud?.players?.find(row=>row.playerId===playerId)??null:null;
const standingsCaption=(prizes)=>[`상금 ${payoutText(prizes.payouts)}`,
  prizes.ranking==='incomplete'?'탈락 순위 기록 없음':null,equityText(prizes)].filter(Boolean).join(' · ');
// A player in play: the share of the chips and what it is worth in prizes. Out: the place and its prize.
function standingsCell(prizes,playerId) {
  const seat=prizes.seats.find(row=>row.playerId===playerId);
  const place=prizes.placements.find(row=>row.playerId===playerId);
  if(place)return `${rankLabel({rank:place.place,rankTo:place.placeTo})}위 · ${shareText(place.prize)}`;
  return seat?`칩 ${shareText(seat.chipShare,1)} · 지분 ${shareText(seat.equity,1)}`:'—';
}
function paintParticipants(view) {
  const list=$('participants-list');
  const signature=JSON.stringify([view?.seats,view?.handInProgress,view?.toAct,displayUnit,view?.blinds,hudShown()?hud:null,standings(view)]);
  if(list._signature===signature)return;
  list._signature=signature;list.replaceChildren();
  if(view?.seats?.length) {
    const table=el('table','participants-table');
    const head=el('tr');
    const showHud=hudShown()&&!!hud,prizes=standings(view);
    for(const label of ['이름','상태','스택',...(prizes?['상금']:[]),...(showHud?['통계']:[])])head.append(el('th','',label));
    table.append(el('caption','',[participantSummary(view),prizes?standingsCaption(prizes):null].filter(Boolean).join(' · ')),el('thead'),el('tbody'));
    table.tHead.append(head);
    for(const seat of view.seats) {
      const row=el('tr',`participant-row${seat.playerId===viewerId(view)?' is-hero':''}`);
      const stack=el('td');stack.append(amountNode(seat.stack));
      row.append(el('th','',seat.playerId===viewerId(view)?'나':(seat.name??seat.playerId)),el('td','',seatPresentation(view,seat).status),stack);
      if(prizes)row.append(el('td','participant-prize num',standingsCell(prizes,seat.playerId)));
      if(showHud)row.append(el('td','participant-hud num',hudLine(hudRow(seat.playerId))));
      row.firstChild.scope='row';
      table.tBodies[0].append(row);
    }
    list.append(table);
  }
  paintSeatDetails();
}
function paintSeatDetails() {
  const seat=ui.view?.seats?.find(s=>s.playerId===selectedSeatId);
  if(!seat)return;
  $('seat-detail-title').textContent=seat.name??seat.playerId;
  const body=$('seat-detail-body');
  let live=body.querySelector('.seat-detail-live');
  if(!live){live=el('div','seat-detail-live');body.prepend(live);}
  const row=hudRow(seat.playerId);
  live.replaceChildren(el('p','',seatPresentation(ui.view,seat).status),amountNode(seat.stack),el('p','',`이번 스트리트 베팅 ${amountText(seat.bet)}`),
    ...(row?[el('p','seat-hud num',`통계 · ${hudLine(row)}`),el('p','seat-hud-note','AI 플레이어가 받는 것과 같은 공개 관측 통계입니다. 표본이 작으면 크게 흔들립니다.')]:[]));
}
// Notes are built once per opening so a repaint never steals the caret.
function paintSeatNotes(seat) {
  if(participantMode||!appGameId||seat?.kind!=='ai')return;
  const saved=readOpponentNotes(appGameId)[seat.playerId]??{guess:'',note:''};
  const box=el('div','seat-notes');
  box.append(el('h2','','상대 노트'));
  const guessLabel=el('label','seat-notes-field','성향 추정');
  const guess=document.createElement('select');guess.id='seat-note-guess';
  for(const [value,label] of GUESS_CHOICES){const option=document.createElement('option');option.value=value;option.textContent=label;guess.append(option);}
  guess.value=saved.guess;guessLabel.append(guess);
  const noteLabel=el('label','seat-notes-field','메모');
  const note=document.createElement('input');note.id='seat-note-text';note.type='text';note.maxLength=200;note.autocomplete='off';note.value=saved.note;
  noteLabel.append(note);
  const status=el('p','seat-notes-status');status.setAttribute('role','status');
  const save=()=>{status.textContent=saveOpponentNote(appGameId,seat.playerId,{guess:guess.value,note:note.value})?'저장했습니다 (이 브라우저에만)':'저장하지 못했습니다';};
  guess.addEventListener('change',save);note.addEventListener('change',save);
  box.append(guessLabel,noteLabel,status,el('p','seat-hud-note','게임이 끝나고 종합 리뷰가 게시되면 실제 설정과 비교해 보여 줍니다.'));
  $('seat-detail-body').append(box);
}
function openSeatDetails(playerId) {
  selectedSeatId=playerId;$('seat-detail-body').replaceChildren();paintSeatDetails();
  paintSeatNotes(ui.view?.seats?.find(s=>s.playerId===playerId));
  dialogs.open($('seat-overlay'),()=>dialogs.close());
}
// After the review is published the host route names each AI's configured
// style; the final panel sets it beside the viewer's own guesses.
let reveal=null,revealLoading=false;
async function loadReveal() {
  if(reveal||revealLoading||participantMode||!appGameId||!ui.review)return;
  revealLoading=true;
  try {
    const response=await appFetch('reveal',{signal:AbortSignal.timeout(8000)});
    if(response.ok){const body=await response.json();if(Array.isArray(body?.players)){reveal=body;paintReview(ui.view);}}
  } catch { /* the review text names the styles too */ } finally {revealLoading=false;}
}
function paintReveal(spectator) {
  const box=$('final-reveal');
  const rows=reveal&&!spectator?compareGuesses(readOpponentNotes(appGameId),reveal):[];
  box.hidden=!rows.length;
  if(!rows.length)return;
  const signature=JSON.stringify(rows);
  if(box._signature===signature)return;
  box._signature=signature;
  const list=el('ul','final-reveal-list');
  for(const row of rows)list.append(el('li',row.match?'is-match':'',`${row.name}: 내 추정 ${row.guessLabel} → 설정 ${row.actualLabel}${row.match?' ✓':''}`));
  const guessed=rows.filter(row=>row.guess);
  box.replaceChildren(el('h2','','상대 성향 — 내 추정과 실제 설정'),list,
    el('p','seat-hud-note',guessed.length?`추정 ${guessed.length}명 중 ${guessed.filter(row=>row.match).length}명 일치`:'좌석 상세에서 성향을 추정해 두면 다음 게임부터 여기서 비교합니다.'));
}

function renderMarkdown(src) {
  const lines = String(src ?? '').split('\n');
  let html = '';
  let list = false;
  const close = () => { if (list) { html += '</ul>'; list = false; } };
  const inline = (s) => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  for (const line of lines) {
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    const li = line.match(/^[-*]\s+(.*)$/);
    if (h) {
      close();
      const tag = `h${h[1].length}`;
      html += `<${tag}>${inline(h[2])}</${tag}>`;
    } else if (li) {
      if (!list) { html += '<ul>'; list = true; }
      html += `<li>${inline(li[1])}</li>`;
    } else if (line.trim() === '') {
      close();
    } else {
      close();
      html += `<p>${inline(line)}</p>`;
    }
  }
  close();
  return html;
}

// 오버레이가 이미 "종합 리뷰" 제목을 달고 있으므로 본문 맨 앞 문서 제목은 중복이다.
function reviewBody(src) {
  const lines = String(src ?? '').split('\n');
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i += 1;
  if (i < lines.length && /^#\s+/.test(lines[i])) return lines.slice(i + 1).join('\n');
  return lines.join('\n');
}

function paintTop(view) {
  $('hand-no').textContent = view?.handLimit ? `${view.handNo} / ${view.handLimit}` : (view?.handNo ?? '—');
  const cash = view?.mode === 'cash-training';
  $('game-mode').textContent = cash ? '캐시 연습' : '토너먼트';
  if(view?.dealBias && view.dealBias!=='off') $('game-mode').textContent += ' · 유리한 딜 (평가 제외)';
  for (const row of document.querySelectorAll('[data-tournament-meta]')) row.hidden = cash;
  const net = view?.sessionNet?.[viewerId(view)];
  $('session-net').closest('.meta-seg').hidden = !cash || isSpectating(view);
  $('session-net').textContent = amountText(net, view?.blinds?.[1], true);
  $('participants-summary').textContent = view ? participantSummary(view) : '참가자 —';
  cashResetNote.hidden = !(cash && view.handInProgress === false && !view.gameOver && view.handNo > 0);
  // Cash stacks are already restored in the view, so the viewer's stack is the next start.
  const restored = view?.seats?.find((seat) => seat.playerId === viewerId(view))?.stack;
  cashResetNote.textContent = Number.isSafeInteger(restored)
    ? `다음 핸드는 ${withParticle(formatAmount(restored, view.blinds?.[1], displayUnit).primary)} 다시 시작합니다.`
    : '다음 핸드는 시작 스택으로 다시 시작합니다.';
  $('learning-scope').textContent = cash
    ? '새 세션은 프리플롭 기준표 v3(2~9인 오픈·오픈 대응·3벳 대응)를 참고합니다. 투영 참고와 트리 밖 선택은 점수에서 제외하며, 기존 세션은 기록된 출처를 유지합니다. 포스트플랍은 채점하지 않고 사실 카드로 복기합니다.'
    : '토너먼트는 15BB 이하 푸시/폴드와 80~150BB 깊이의 프리플랍을 기준표 v3와 비교합니다. 그 사이 깊이는 투영 참고(점수 제외)이고, 포스트플랍은 사실 카드로 복기하세요.';
  $('level').textContent = view == null ? '—' : String((view.level ?? 0) + 1);
  $('blinds').textContent = view?.blinds ? `${formatChip(view.blinds[0])} / ${formatChip(view.blinds[1])} 칩${view.ante ? ` · 앤티 ${formatChip(view.ante)}` : ''} · 1 BB = ${formatChip(view.blinds[1])} 칩` : '—';
  paintLevelLeft(view);
}

function paintLevelLeft(view = ui.view) {
  const seconds = view ? levelSecondsOf(view) : null;
  const left = view ? handsUntilLevel(view) : null;
  $('level-left').textContent = seconds !== null ? formatLevelSeconds(seconds) : left == null ? '—' : String(left);
  $('level-left-unit').hidden = seconds !== null;
}

// What the viewer's own cards make with the board as drawn — during a staged
// runout that is the street on screen, never the full board in the view.
function paintHeroHand(boardCards) {
  const chip = document.querySelector('.seat.is-hero .hero-hand');
  if (!chip) return;
  const seat = chip.closest('.seat');
  const shown = currentDisplaySettings().aid !== 'off' && !isSpectating(ui.view) && !seat.classList.contains('is-folded');
  const text = shown ? heroHandLabel(ui.view?.myCards, boardCards) : '';
  chip.hidden = !text;
  if (chip.textContent !== text) chip.textContent = text;
}

function paintBoard(view) {
  const board = $('board');
  const cards = view?.board ?? [];
  paintHeroHand(cards);
  const signature = JSON.stringify(cards);
  if (board.dataset.cards === signature) return;
  board.dataset.cards = signature;
  board.replaceChildren();
  for (let i = 0; i < 5; i += 1) {
    board.append(cards[i] ? cardNode(cards[i]) : cardNode(null, { slot: true }));
  }
}

function paintPots(view) {
  const box = $('pots');
  const signature = JSON.stringify([view?.handNo,view?.handInProgress,view?.pots,view?.legal?.potTotal,view?.blinds,displayUnit]);
  if(box._signature===signature)return;
  box._signature=signature;
  const previous = box.querySelector('.pot-detail');
  const sameHand = box.dataset.handNo === String(view?.handNo);
  const wasOpen = sameHand && previous?.open;
  const hadFocus = sameHand && previous?.contains(document.activeElement);
  box.dataset.handNo = String(view?.handNo);
  box.replaceChildren(svgUse('chip', 'pot-chip'));
  const pot = aggregatePot(view);
  box.hidden = pot.kind === 'hidden';
  if (pot.kind !== 'ready') {box.append(el('span', 'pot-label', pot.kind === 'mismatch' ? '팟 정보 확인 중' : '팟 정보 없음'));return;}
  // "팟" during the hand already counts this street's bets (the usual table convention).
  box.append(el('span', 'pot-label', view.handInProgress === true ? '팟' : '팟 합계'), amountNode(pot.total, view.blinds?.[1], 'pot-amount num'));
  if (showPotBreakdown(view)) {
    const detail = el('details', 'pot-detail');detail.append(el('summary', '', '정산 팟 상세'));
    detail.open = Boolean(wasOpen);
    view.pots.forEach((p,i)=>detail.append(el('div','',`${i ? `사이드 ${i}` : '메인'} · ${amountText(p.amount)}`)));
    box.append(detail);
    if (hadFocus) detail.querySelector('summary').focus({preventScroll:true});
  }
}

function avatarRing() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'avatar-ring');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.setAttribute('aria-hidden', 'true');
  for (const [cls, dash] of [['ring-track', null], ['ring-arc', '40 92']]) {
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('class', cls);
    circle.setAttribute('cx', '24');
    circle.setAttribute('cy', '24');
    circle.setAttribute('r', '21');
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke-width', '3');
    if (dash) {
      circle.setAttribute('stroke-dasharray', dash);
      circle.setAttribute('stroke-linecap', 'round');
    }
    svg.append(circle);
  }
  return svg;
}

function seatCards(seat, view, revealed, mucks) {
  const box = el('div', 'seat-cards');
  if (isSpectating(view)) {
    // A finished game's spectator view carries no hole cards; the showdown's
    // public reveals still show what the last hand was won with.
    const shown = view.holeCardsByPlayerId?.[seat.playerId] ?? revealed[seat.playerId]?.cards ?? [];
    for (const code of shown) box.append(cardNode(code, {small:true}));
    // A public-cards game gives the audience what a player sees of the other seats: backs for a
    // hand in play, the showdown's reveals above, the muck.
    if (!shown.length && view.spectatorCards === 'public') {
      if (mucks.has(seat.playerId)) box.append(el('div', 'plate-tag', '머크'));
      else if (seatPresentation(view, seat).showBacks) box.append(cardNode(null, { faceDown: true, small: true }), cardNode(null, { faceDown: true, small: true }));
    }
    return box;
  }
  if (seat.playerId === viewerId(view)) {
    for (const code of view.myCards ?? []) box.append(cardNode(code, { hero: true }));
    return box;
  }
  if (revealed[seat.playerId]) {
    for (const code of revealed[seat.playerId].cards ?? []) box.append(cardNode(code, { small: true }));
    return box;
  }
  if (mucks.has(seat.playerId)) {
    box.append(el('div', 'plate-tag', '머크'));
    return box;
  }
  if (seatPresentation(view, seat).showBacks) {
    box.append(
      cardNode(null, { faceDown: true, small: true }),
      cardNode(null, { faceDown: true, small: true }),
    );
  }
  return box;
}

function paintSeats(view) {
  const seatRoot = $('seats');
  const betRoot = $('bets');
  const previous = new Map([...seatRoot.children].map(node=>[node.dataset.playerId,node]));
  betRoot.replaceChildren();
  const seats = view?.seats ?? [];
  $('table').classList.toggle('is-crowded', seats.length >= 7);
  if (!seats.length) {seatRoot.replaceChildren();paintParticipants(view);return;}

  const userIdx = Math.max(0, seats.findIndex((s) => s.playerId === viewerId(view)));
  const { map: revealed, mucks } = revealedCards();
  const n = seats.length;
  const positions = blindPositions(view);
  const lastActions = lastActionsBySeat(ui.log);

  for (let i = 0; i < n; i += 1) {
    const seat = seats[(userIdx + i) % n];
    const isHero = seat.playerId === viewerId(view);
    const state = seatPresentation(view, seat);
    const active = state.active;

    const node = previous.get(seat.playerId) ?? el('div', 'seat');
    node.dataset.playerId = seat.playerId;
    node.dataset.status = state.status;
    node.className = 'seat';
    if (isHero) node.classList.add('is-hero');
    if (state.folded) node.classList.add('is-folded');
    if (state.allIn) node.classList.add('is-allin');
    if (state.out) node.classList.add('is-out');
    if (active) node.classList.add('is-to-act');
    // Leave room for rotated hero cards beside the lower seats on dense tables.
    const at = ovalPoint(i, n, n >= 8 ? 40 : 38, 40);
    node.dataset.side = at.x < 50 ? 'left' : 'right';
    node.dataset.betBand = at.y > 75 ? 'lower' : at.y < 16 ? 'top' : at.y < 40 ? 'upper' : 'middle';
    node.dataset.betEdge = at.y < 25 || at.y > 75 ? 'bottom' : at.x < 50 ? 'right' : 'left';
    node.style.left = `${at.x}%`;
    node.style.top = `${at.y}%`;
    node.style.setProperty('--desktop-seat-x', `${at.x}%`);
    node.style.setProperty('--desktop-seat-y', `${at.y}%`);
    const mobile = mobileSeatSlot(i,n);
    node.style.setProperty('--seat-x', `${mobile.x}%`);
    node.style.setProperty('--seat-y', `${mobile.y}%`);
    node.dataset.slot = mobile.slot;

    const plate = node.querySelector('.plate') ?? el('button', 'plate');
    plate.type = 'button';
    plate.setAttribute('aria-label', `${seat.name ?? seat.playerId}, ${positions[seat.playerId] ?? ''}, ${state.status}, 스택 ${amountText(seat.stack)}, 이번 스트리트 베팅 ${amountText(seat.bet)}. 좌석 상세`);
    plate.onclick = () => openSeatDetails(seat.playerId);
    plate.replaceChildren();
    const info = el('span', 'plate-info');
    info.append(el('span', 'plate-name', isHero ? '나' : (seat.name ?? seat.playerId)));
    // An eliminated seat keeps its place but shrinks to its name and status.
    if (state.out) plate.append(info);
    else {
      const avatarWrap = el('span', 'avatar-wrap');
      avatarWrap.append(el('span', 'avatar', (seat.name ?? '?').slice(0, 1)));
      if (active) avatarWrap.append(avatarRing());
      info.append(amountNode(seat.stack, view.blinds?.[1], 'plate-stack'));
      plate.append(avatarWrap, info);
    }

    // One status line per plate: out > all-in > fold > turn > last action > nothing.
    const statusGroup=el('span','plate-status');
    const lastAction = lastActions[seat.playerId];
    if (lastAction) plate.setAttribute('aria-label',`${plate.getAttribute('aria-label')}, 마지막 액션 ${lastAction.label}${lastAction.amount==null?'':` ${amountText(lastAction.amount)}`}`);
    if (state.out || state.allIn || state.folded) {
      statusGroup.append(el('span', `plate-tag ${state.out ? 'is-out' : state.allIn ? 'is-allin' : 'is-fold'}`, state.status));
    } else if (active) {
      const thinking = !isHero && seat.kind === 'ai';
      statusGroup.append(el('span', `plate-tag is-turn${thinking ? ' plate-thinking' : ''}`, thinking ? plateThinkingText() : state.status));
    } else if (lastAction) {
      const badge = el('span', 'plate-action', lastAction.label);
      if (lastAction.amount != null) badge.append(el('span','plate-action-amount', ` ${formatAmount(lastAction.amount,view.blinds?.[1],displayUnit).primary}`));
      statusGroup.append(badge);
    } else if (state.status !== '플레이 중') {
      statusGroup.append(el('span', 'plate-tag', state.status));
    }
    plate.append(statusGroup);
    // The phone's hand-strength chip; paintBoard fills it from the board on screen.
    if (isHero && !state.out) plate.append(el('span', 'hero-hand'));
    if (active) plate.append(el('span', 'plate-deadline'));
    const position = positions[seat.playerId];
    if (state.showButton || position) {
      const badge = el('span', `dealer-btn${position?.includes('SB') ? ' is-sb' : position === 'BB' ? ' is-bb' : ''}`, position ?? 'D');
      badge.title = position === 'D/SB' ? '딜러 · 스몰 블라인드' : position === 'SB' ? '스몰 블라인드' : position === 'BB' ? '빅 블라인드' : '딜러';
      plate.append(badge);
    }
    if (state.showBet) {
      const bet = el('span', 'seat-bet', `베팅 ${formatAmount(seat.bet, view.blinds?.[1], displayUnit).primary}`);
      plate.append(bet);
    }

    const cards=seatCards(seat, view, revealed, mucks);
    node.querySelector('.seat-cards')?.remove();
    node.prepend(cards);
    if(!plate.parentNode)node.append(plate);
    if(!node.parentNode)seatRoot.append(node);
    previous.delete(seat.playerId);

    // One place for committed chips on every seat, the viewer's included.
    if (state.showBet) {
      const marker = el('span', 'bet-marker');
      marker.setAttribute('aria-hidden', 'true');
      marker.dataset.playerId = seat.playerId;
      marker.title = `${seat.name ?? seat.playerId} · 이번 스트리트 베팅 ${amountText(seat.bet)}`;
      marker.append(svgUse('chip', 'bet-chip'), el('span', 'bet-amount', formatAmount(seat.bet, view.blinds?.[1], displayUnit).primary));
      plate.append(marker);
    }
  }
  for(const node of previous.values())node.remove();
  paintParticipants(view);
}

// The acting AI's plate counts up with the stage status line (same turn clock).
function plateThinkingText() {
  const seconds = thinkingTurn ? Math.max(0, Math.floor((Date.now() - thinkingTurn.start) / 1000)) : 0;
  return `생각 중 · ${seconds}초`;
}
function paintPlateThinking() {
  const node = document.querySelector('.seat.is-to-act .plate-thinking');
  if (node && node.textContent !== plateThinkingText()) node.textContent = plateThinkingText();
}

function paintThinking(view) {
  const box = $('thinking');
  const idle = $('idle-hint');
  idle.hidden = !!view;
  if (!view) idle.textContent = '게임을 기다리는 중…';
  const actor = view?.seats?.find(seat=>seat.playerId===view.toAct);
  const active = view?.handInProgress === true && !view.gameOver && actor?.kind === 'ai';
  if (!active) {thinkingTurn=null;box.hidden=true;box.textContent='';$('thinking-announcement').textContent='';return;}
  const actionCount=(ui.log??[]).filter(event=>event.type==='action').length;
  const key = `${view.handNo}:${view.street}:${view.toAct}:${actionCount}`;
  if (thinkingTurn?.key !== key) thinkingTurn={key,start:Date.now()};
  const seconds=Math.max(0,Math.floor((Date.now()-thinkingTurn.start)/1000));
  box.hidden=false;
  const text=`${playerName(view.toAct)} 생각 중… ${seconds}초${seconds>=25?' · 오래 걸리고 있습니다':''}`;
  if(box.textContent!==text)box.textContent=text;
  const announcement=`${playerName(view.toAct)} 생각 중${seconds>=25?' · 오래 걸리고 있습니다':''}`;
  if($('thinking-announcement').textContent!==announcement)$('thinking-announcement').textContent=announcement;
}

function paintHandResult(handNo = ui.handResult?.handNo) {
  if (handNo !== ui.handResult?.handNo) return;
  const box=$('hand-result'),result=ui.handResult,view=ui.view;
  const frame=handResultFrame({result,hold:ui.resultHold,log:ui.log,view,
    now:Date.now()+serverOffsetMs,reducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches});
  paintBoard({...view,board:frame.board});
  const winners=new Set(frame.visible ? result?.winners.map(row=>row.playerId) : []);
  for(const seat of document.querySelectorAll('.seat'))seat.classList.toggle('is-winner',winners.has(seat.dataset.playerId));
  box.hidden=!frame.visible;
  // Pot → winners once, when this hand's held result first shows live (not after a jump, not instant pace).
  const baseline=awardBaseline;awardBaseline={handNo:result?.handNo??null,visible:frame.visible};
  if(result && baseline && frame.visible && ui.resultHold?.handNo===result.handNo && !(baseline.handNo===result.handNo && baseline.visible)
    && motionInput.source==='live' && motionInput.contiguous)
    playAwardSoon(result.winners.map(row=>row.playerId));
  resultStaging=!!result && !frame.visible;
  paintLastResultControl();
  if(!result) {box.replaceChildren(cashResetNote);delete box.dataset.handNo;delete box.dataset.signature;return;}
  if(!frame.visible)return;
  // Rebuilt only for another hand, viewer, net or unit, so side frames keep the node.
  const signature=JSON.stringify([result.key,result.viewer,result.myNet,displayUnit]);
  if(box.dataset.signature!==signature) {
    box.dataset.signature=signature;box.dataset.handNo=String(result.handNo);box.replaceChildren();
    const {head,body}=renderHandResultCard(box,result,{playerName,unit:displayUnit});
    body.append(cashResetNote);
    const live=el('span','hand-result-live');head.append(live);
    const counter=el('span','hand-result-countdown');counter.setAttribute('aria-hidden','true');live.append(counter);
    const skip=el('button','btn btn-ghost hand-result-skip','건너뛰기');skip.type='button';
    skip.onclick=async()=>{
      // The game's last hand: nothing on the server waits on it, so "결과 보기"
      // opens the final result in this page only.
      if(ui.view?.gameOver && ui.view.handNo===result.handNo) {
        finalRevealedHand=result.handNo;
        if(document.activeElement===skip)(compactLayout()?$('side-open'):$('tab-log')).focus();
        paintHandResult();settleLastResult(ui.view);paintReview(ui.view);return;
      }
      const captured=result.handNo;const hadFocus=document.activeElement===skip;skip.disabled=true;
      try {
        const response=await appFetch('skip-result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({handNo:captured})});
        const body=await response.json();
        if(!response.ok || body.skipped!==true)throw Error('SKIP_UNAVAILABLE');
      } catch { /* Both rejection and success hide this hand's skip control. */ }
      finally {if(ui.handResult?.handNo===captured){skip.hidden=true;skipHiddenForHand=captured;if(hadFocus)(compactLayout()?$('side-open'):$('tab-log')).focus();}}
    };
    live.append(skip);
  }
  // The hand that ended the game counts down to the final result while that
  // waits on it (any viewer may open it at once); other hands count down to the next one.
  const last=view?.gameOver===true,counting=frame.remainingSeconds!==null&&(!last||finalHolding(view));
  const countdown=box.querySelector('.hand-result-countdown');
  const text=counting?`${last?'최종 결과':'다음 핸드'} ${frame.remainingSeconds}초`:'';
  if(countdown.textContent!==text)countdown.textContent=text;
  const skip=box.querySelector('.hand-result-skip'),label=last?'결과 보기':'건너뛰기';
  if(skip.textContent!==label)skip.textContent=label;
  skip.hidden=last?!counting:!(appGameId && !participantMode && !isSpectating(view)
    && view.seats.filter(seat=>seat.kind==='human').length===1 && counting && skipHiddenForHand!==result.handNo);
}
setInterval(()=>{const handNo=ui.handResult?.handNo;if(handNo!=null)paintHandResult(handNo);settleFinalHold();},250);

// "직전 결과": the latest finished hand stays one click away through the next
// hand and after the game. It waits while this hand's result is still staging,
// so an all-in runout is never shown early.
let resultStaging=false,lastResultShown=null,lastResultOpenedAt=null;
function paintLastResultControl() {
  const button=$('last-result-open'),result=ui.lastHandResult;
  button.disabled=!result||resultStaging;
  const label=result?`직전 결과 보기 · 핸드 ${result.handNo}`:'직전 결과 없음';
  if(button.getAttribute('aria-label')!==label){button.setAttribute('aria-label',label);button.title=label;}
}
function paintLastResult() {
  const result=lastResultShown,body=$('last-result-body');
  if(!result)return;
  const key=`${result.key}:${displayUnit}:${result.myNet}`;
  if(body.dataset.key!==key){
    body.dataset.key=key;body.replaceChildren();
    const card=el('div','hand-result is-recap');renderHandResultCard(card,result,{playerName,unit:displayUnit});body.append(card);
  }
  $('last-result-replay').hidden=participantMode||isSpectating(ui.view)||!ui.handReplays?.[result.handNo];
}
function openLastResult() {
  if(!ui.lastHandResult||resultStaging)return;
  // The dialog keeps the hand it opened on, even if another hand finishes.
  lastResultShown=ui.lastHandResult;
  lastResultOpenedAt={decision:ui.view?.legal?.decisionId??null,ended:!!ui.view?.gameOver||ui.sessionEnded,final:finalState(ui.view).open,watching:isSpectating(ui.view)};
  paintLastResult();
  dialogs.open($('last-result-overlay'),closeLastResult);
}
function closeLastResult({toAction=false}={}) {
  const overlay=$('last-result-overlay');
  lastResultShown=null;lastResultOpenedAt=null;
  if(dialogs.active===overlay)dialogs.close();else overlay.hidden=true;
  const trigger=$('last-result-open');
  const action=toAction?[...$('action-bar').querySelectorAll('button')].find(node=>!node.disabled&&!node.hidden&&node.getClientRects().length):null;
  if(action)action.focus();
  else if(document.activeElement===document.body||trigger.disabled)(trigger.disabled?$('tab-log'):trigger).focus();
}
// A new turn, the game ending, the final result opening or a switch to watching
// (since it opened) closes the recap: the action bar, the last hand on the table
// and the final screen must not wait behind it.
function settleLastResult(view) {
  if(dialogs.active!==$('last-result-overlay')||!lastResultOpenedAt)return;
  const turn=!!view?.legal && !isSpectating(view) && view.legal.decisionId!==lastResultOpenedAt.decision;
  const ended=((!!view?.gameOver||ui.sessionEnded)&&!lastResultOpenedAt.ended)||(finalState(view).open&&!lastResultOpenedAt.final);
  if(turn||ended||isSpectating(view)!==lastResultOpenedAt.watching)closeLastResult({toAction:turn});
  else paintLastResult();
}


function writeAmountField(value) {
  const input = $('raise-amount');
  if (document.activeElement === input) return;
  input.value = amountEditor.state.text;
}

function markAmountValid(valid) {
  $('raise-amount').closest('.amount-field').classList.toggle('is-invalid', !valid);
  $('raise-amount').setAttribute('aria-invalid', String(!valid));
  const malformed = amountEditor.state.unit === 'bb' ? 'BB 숫자(소수 둘째 자리까지)와 합법 범위를 확인해 주세요.' : '칩 정수와 합법 범위를 확인해 주세요.';
  $('amount-error').textContent = !valid ? malformed : amountEditor.state.pendingCorrection ? '합법 범위로 보정했습니다. 레이즈를 눌러 금액을 확인해 주세요.' : amountEditor.state.confirmedCorrection ? `보정된 금액(${amountText(amountEditor.state.value)})을 확인했습니다. 레이즈를 다시 눌러 제출하세요.` : '';
  if ($('amount-error').textContent && compactLayout()) setOptionsExpanded(true);
}

// The phone stepper follows the other raise controls and stops at the legal ends.
let stepperOff = true;
function syncStepper(legal = ui.view?.legal) {
  $('raise-dec').disabled = stepperOff || !legal || raiseTo <= legal.minRaiseTo;
  $('raise-inc').disabled = stepperOff || !legal || raiseTo >= legal.maxRaiseTo;
}

function setRaiseTo(value, { fromInput = false } = {}) {
  const legal = ui.view?.legal;
  if (!legal || pendingAction) return;
  raiseTo = fromInput ? amountEditor.state.value : amountEditor.choose(value, legal).value;
  syncStepper(legal);
  $('raise-slider').value = String(raiseTo);
  setBtnLabel($('btn-raise'), raiseLabel(raiseTo), raiseTo);
  if (!fromInput) $('raise-amount').value = amountEditor.state.text;
}

function commitAmount() {
  const legal = ui.view?.legal;
  if (!legal || pendingAction) return;
  const input = $('raise-amount');
  const state = amountEditor.commit(legal);
  raiseTo = state.value; input.value = state.text;
  syncStepper(legal);
  $('raise-slider').value = String(raiseTo);
  setBtnLabel($('btn-raise'), raiseLabel(raiseTo), raiseTo);
  markAmountValid(!state.invalid);
}

// The field reads and writes the display unit: big blinds when this view has one.
function syncAmountUnit(legal, view = ui.view) {
  const before = amountEditor.state.unit;
  const state = amountEditor.setUnit(displayUnit, view?.blinds?.[1], legal);
  if (state.unit !== before && legal.decisionId === lastDecisionId) {
    // Same decision, new unit: the amount is unchanged, its text and the
    // malformed-input message follow the unit.
    if (!state.invalid) raiseTo = state.value;
    const input = $('raise-amount');
    if (document.activeElement !== input || !state.invalid) input.value = state.text;
    markAmountValid(!state.invalid);
  }
  const unit = state.unit === 'bb' ? 'BB' : '칩';
  const input = $('raise-amount');
  $('raise-amount-label').textContent = `총액 (${unit})`;
  input.setAttribute('aria-label', `이번 스트리트 레이즈 총액 직접 입력 (${unit})`);
  input.setAttribute('inputmode', unit === 'BB' ? 'decimal' : 'numeric');
}

function adoptDecision(legal, view = ui.view) {
  if (legal.decisionId !== lastDecisionId) {
    lastDecisionId = legal.decisionId;
    disarmFold();
    raiseTo = amountEditor.adopt(legal, defaultRaiseTo(view, legal)).value;
    $('raise-amount').value = amountEditor.state.text;
    markAmountValid(true);
    const intent = $('intent-note');
    if (intent) intent.value = '';
    for (const tag of document.querySelectorAll('.intent-tag.is-on')) tag.classList.remove('is-on');
    // A big decision is the one worth a word of intent: the folded memo control says so.
    // Only its colour and label change, never its size or place.
    const toggle = $('intent-note-toggle');
    if (toggle) {
      const big = bigDecision(view, legal);
      toggle.classList.toggle('is-nudge', big);
      toggle.textContent = big ? '의도 태그' : '메모 추가';
    }
  }
}

// "내 차례 · 콜 1 BB 또는 레이즈" — what this decision allows, in the display unit.
function turnPrompt(view) {
  const legal = view?.legal;
  if (!legal) return null;
  const verb = legal.canRaise ? PRIMARY_VERB_LABEL[primaryVerb(view, legal.minRaiseTo)] : null;
  if (legal.canCheck) return verb ? `내 차례 · 체크 또는 ${verb}` : '내 차례 · 체크할 수 있습니다';
  const call = `콜 ${amountText(legal.callAmount)}`;
  return verb ? `내 차례 · ${call} 또는 ${verb}` : `내 차례 · ${call}`;
}

// "벳 6 BB" / "레이즈 15 BB" / "올인 97 BB" — the amount is the street total.
function raiseLabel(amount) {
  return PRIMARY_VERB_LABEL[primaryVerb(ui.view, amount)];
}

function syncRaisePanel(legal) {
  adoptDecision(legal);
  raiseTo = clampRaiseTo(raiseTo, legal);
  const slider = $('raise-slider');
  slider.min = String(legal.minRaiseTo);
  slider.max = String(legal.maxRaiseTo);
  slider.value = String(raiseTo);
  setBtnLabel($('btn-raise'), raiseLabel(raiseTo), raiseTo);
  writeAmountField(raiseTo);
  $('raise-range').textContent = `이번 스트리트 총액 · 최소 ${amountText(legal.minRaiseTo)} · 최대 ${amountText(legal.maxRaiseTo)}`;
}

function paintEndedControls() {
  pendingAction=true;
  $('action-status').textContent='종료된 게임 기록입니다.';
  for(const id of ['action-bar','action-reconcile','action-retry','action-notice'])$(id).hidden=true;
}
const POSTFLOP_PRESETS = new Set(['third', 'twothird', 'threequarter']);
function paintActionBar(view) {
  const bar = $('action-bar');
  const legal = view?.legal;
  const mine = Boolean(legal) && !view?.gameOver && !ui.sessionEnded && !isSpectating(view);
  bar.hidden = !mine;
  if (!mine) return;
  const hero=view.seats?.find(s=>s.playerId===viewerId(view));
  const pot=aggregatePot(view);
  const cards=(view.myCards??[]).map(code=>cardLabel(formatCard(code))).join(', ');
  $('action-summary').textContent = `내 스택 ${amountText(hero?.stack)} · 팟 ${pot.kind==='ready' ? amountText(pot.total) : '정보 확인 중'} · 내 카드 ${cards}`;
  paintDecisionAid(view);
  syncAmountUnit(legal, view);
  adoptDecision(legal, view);

  const shortAllIn = legal.minRaiseTo > legal.maxRaiseTo;
  const raiseOff = pendingAction || !legal.canRaise;
  $('btn-fold').disabled = pendingAction;
  $('btn-check').hidden = !legal.canCheck;
  $('btn-check').disabled = pendingAction;
  $('btn-call').hidden = Boolean(legal.canCheck);
  $('btn-call').disabled = pendingAction;
  setBtnLabel($('btn-call'), '콜', legal.callAmount);

  $('raise-panel').hidden = shortAllIn;
  $('act-sep').hidden = shortAllIn;
  $('raise-slider').disabled = raiseOff;
  $('btn-raise').disabled = raiseOff;
  $('btn-raise').hidden = shortAllIn;
  const amount = $('raise-amount');
  amount.disabled = raiseOff;
  stepperOff = raiseOff;
  amount.closest('.amount-field').classList.toggle('is-disabled', raiseOff);
  // Preflop adds the reference sizes; later streets add ⅓ and ¾ pot.
  for (const btn of $('raise-panel').querySelectorAll('[data-preset]')) {
    const multiple = btn.dataset.preset === 'rfi' ? 2.5 : btn.dataset.preset === 'threebet' ? 8.5 : null;
    const postflopOnly = POSTFLOP_PRESETS.has(btn.dataset.preset);
    const available = multiple !== null ? view.street === 'preflop' && bbRaiseTo(legal, view.blinds?.[1], multiple) !== null
      : !postflopOnly || view.street !== 'preflop';
    btn.hidden = !available;
    btn.disabled = raiseOff || !available;
  }

  $('btn-allin-only').hidden = !shortAllIn;
  $('btn-allin-only').disabled = pendingAction || !legal.canRaise;
  setBtnLabel($('btn-allin-only'), '올인', legal.maxRaiseTo);
  if (!shortAllIn) syncRaisePanel(legal);
  syncStepper(legal);
}

function logNode(item, verb, bb) {
  switch (item.type) {
    case 'hand_start': {
      const row = el('div', 'log-divider');
      const label = el('div', 'log-divider-text', `핸드 ${item.handNo} · 버튼 ${playerName(item.button)}`);
      const btn = el('button', 'replay-open', '복기');
      btn.type = 'button';
      const replay = ui.handReplays?.[item.handNo];
      if (!replay) btn.disabled = true;
      else if (replay.unavailable) btn.title = formatReplay(replay).message ?? '';
      btn.addEventListener('click', () => openReplay(item.handNo));
      label.append(btn);
      row.append(
        el('div', 'log-divider-rule'),
        label,
        el('div', 'log-divider-rule'),
      );
      return row;
    }
    case 'level_up': {
      const row = el('div', 'log-divider');
      row.append(
        el('div', 'log-divider-rule'),
        el('div', 'log-divider-text', `레벨 업 · 블라인드 ${formatChip(item.sb)}/${formatChip(item.bb)}`),
        el('div', 'log-divider-rule'),
      );
      return row;
    }
    case 'blinds_posted': {
      const row = el('div', 'log-row');
      row.append(
        el('span', 'log-text', '블라인드 게시'),
        el('span', 'log-amount num', `${formatChip(item.sb)}/${formatChip(item.bb)}${anteOf(item) ? ` · 앤티 ${formatChip(anteOf(item))}` : ''}`),
      );
      return row;
    }
    case 'action': {
      const row = el('div', 'log-row');
      row.append(
        el('span', 'log-name', playerName(item.playerId)),
        el('span', `log-act is-${verb}`, ACTION[verb] ?? verb),
      );
      if (item.allIn) row.append(el('span', 'log-act is-allin', '올인'));
      if ((item.action === 'raise' || item.action === 'call') && item.amount != null) {
        row.append(el('span', 'log-amount num', amountText(item.amount, bb)));
      }
      return row;
    }
    case 'street': {
      const row = el('div', 'log-street');
      row.append(el('span', 'log-street-name', STREET[item.street] ?? item.street));
      for (const code of item.board ?? []) row.append(miniCard(code));
      return row;
    }
    case 'showdown': {
      const box = el('div','log-group');
      for (const reveal of item.reveals ?? []) {
        const row = el('div', 'log-row');
        row.append(el('span', 'log-name', playerName(reveal.playerId)));
        for (const code of reveal.cards ?? []) row.append(miniCard(code));
        if (reveal.handName) row.append(el('span', 'log-amount', reveal.handName));
        box.append(row);
      }
      for (const pid of item.mucks ?? []) {
        const row = el('div', 'log-row');
        row.append(el('span', 'log-name', playerName(pid)), el('span', 'log-act is-fold', '머크'));
        box.append(row);
      }
      return box;
    }
    case 'pot_award': {
      const row = el('div', 'log-row');
      const winners = (item.winners ?? []).map((w) => playerName(w.playerId)).join(', ') || '없음';
      row.append(
        el('span', 'log-text', `팟 ${amountText(item.amount, bb)} → ${winners}`),
      );
      return row;
    }
    case 'bust':
      return el('div', 'log-row', `${playerName(item.playerId)} 탈락`);
    case 'game_over': {
      const label = item.result === 'win' ? '우승'
        : item.result === 'lose' ? '패배'
          : item.result === 'completed' ? '세션 완료'
            : item.result;
      const row = el('div', 'log-divider');
      row.append(
        el('div', 'log-divider-rule'),
        el('div', 'log-divider-text', `게임 종료 · ${label}`),
        el('div', 'log-divider-rule'),
      );
      return row;
    }
    case 'narration':
      return el('div', 'log-note', formatNarration(item, ui.view?.seats ?? []) || (item.text ?? ''));
    default:
      return el('div', 'log-row', item.text ?? item.type ?? '');
  }
}

const expandedLogHands = new Set();

// Past hands fold to their divider and a one-line result; the latest hand stays
// open, and so does a hand the reader is scrolled into when a new one starts.
function groupLogHands(list, contexts, readingIndex = null) {
  const handOf = [];
  const awards = new Map();
  let hand = 0;
  ui.log.forEach((item, i) => {
    if (item.type === 'hand_start') hand = item.handNo;
    handOf[i] = hand;
    if (item.type !== 'pot_award') return;
    const award = awards.get(hand) ?? { amount: 0, bb: contexts[i], winners: [] };
    award.amount += Number.isSafeInteger(item.amount) ? item.amount : 0;
    for (const winner of item.winners ?? []) if (!award.winners.includes(winner.playerId)) award.winners.push(winner.playerId);
    awards.set(hand, award);
  });
  const reading = readingIndex == null ? null : handOf[Number(readingIndex)];
  if (reading && reading !== hand && !list._pastHands?.has(reading)) expandedLogHands.add(reading);
  const pastHands = new Set();
  for (const row of list.children) {
    const i = Number(row.dataset.logIndex);
    const rowHand = handOf[i];
    const past = rowHand > 0 && rowHand !== hand;
    if (past) pastHands.add(rowHand);
    const open = !past || expandedLogHands.has(rowHand);
    if (ui.log[i]?.type === 'hand_start') paintLogHandHead(row, rowHand, past, open, awards.get(rowHand));
    else row.classList.toggle('is-collapsed', !open);
  }
  list._pastHands = pastHands;
}

function paintLogHandHead(row, handNo, past, open, award) {
  row.classList.toggle('is-past', past);
  let toggle = row.querySelector('.log-hand-toggle');
  let summary = row.querySelector('.log-hand-summary');
  if (!past) {toggle?.remove();summary?.remove();return;}
  if (!toggle) {
    toggle = el('button', 'log-hand-toggle');
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      if (expandedLogHands.has(handNo)) expandedLogHands.delete(handNo); else expandedLogHands.add(handNo);
      groupLogHands($('log-list'), logBlindContexts(ui.log, ui.handReplays));
    });
    row.querySelector('.log-divider-text')?.prepend(toggle);
  }
  toggle.textContent = open ? '▾' : '▸';
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', `핸드 ${handNo} 기록 ${open ? '접기' : '펼치기'}`);
  if (!summary) {summary = el('div', 'log-hand-summary');row.append(summary);}
  summary.textContent = award?.winners.length
    ? `승자 ${award.winners.map(playerName).join(', ')} · 팟 ${formatAmount(award.amount, award.bb, displayUnit).primary}`
    : '결과 기록 없음';
}

function paintLog() {
  const list = $('log-list');
  if (!ui.log.length) {
    list.replaceChildren(el('div', 'log-empty', '아직 이벤트가 없습니다.'));
    list._keys=[];list._unread=0;$('log-new').hidden=true;
    return;
  }
  const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  const scroll=list.scrollTop;
  const oldKeys=list._keys??[];
  const focused=document.activeElement;
  const focusedRow=focused?.closest('[data-log-index]');
  const anchor=[...list.children].find(node=>node.getBoundingClientRect().bottom>list.getBoundingClientRect().top);
  const anchorIndex=anchor?.dataset.logIndex;
  const anchorOffset=anchor?.getBoundingClientRect().top-list.getBoundingClientRect().top;
  const contexts=logBlindContexts(ui.log,ui.handReplays);
  const keys=ui.log.map((item,i)=>{const replay=item.type==='hand_start'?ui.handReplays?.[item.handNo]:null;return JSON.stringify([item,contexts[i],displayUnit,viewerId(ui.view),replay?{unavailable:replay.unavailable??false,reason:replay.reason??null}:null]);});
  if(JSON.stringify(oldKeys)===JSON.stringify(keys))return;
  const appendOnly=oldKeys.length>0 && oldKeys.every((key,i)=>key===keys[i]);
  const verbs = actionVerbs(ui.log);
  const previous=new Map([...list.children].map(node=>[Number(node.dataset.logIndex),node]));
  const rows=[];
  for (let i=appendOnly ? oldKeys.length : 0;i<ui.log.length;i++) {
    const item=ui.log[i];
    if (item.type === 'talk') continue;
    const node=oldKeys[i]===keys[i] ? previous.get(i) : null;
    const row=node??logNode(item, verbs.get(item), contexts[i]);
    row.dataset.logIndex=String(i);
    if(appendOnly)list.append(row);else rows.push(row);
  }
  if(!appendOnly) list.replaceChildren(...rows);
  groupLogHands(list, contexts, stick ? null : anchorIndex);
  // Rebuilt rows lose focus; return it to the same control (replay or fold toggle).
  if(!appendOnly && focusedRow) {
    const control=focused.classList.contains('log-hand-toggle') ? '.log-hand-toggle' : '.replay-open';
    list.querySelector(`[data-log-index="${focusedRow.dataset.logIndex}"] ${control}`)?.focus({preventScroll:true});
  }
  list._keys=keys;
  if (stick) {list.scrollTop = list.scrollHeight;list._unread=0;$('log-new').hidden=true;}
  else {
    list.scrollTop=scroll;
    const restored=anchorIndex==null?null:list.querySelector(`[data-log-index="${anchorIndex}"]`);
    if(restored)list.scrollTop+=restored.getBoundingClientRect().top-list.getBoundingClientRect().top-anchorOffset;
    list._unread=(list._unread??0)+ui.log.slice(oldKeys.length).filter(item=>item.type!=='talk').length;
    if(list._unread){$('log-new').hidden=false;$('log-new').textContent=`새 이벤트 ${list._unread}개 · 최신으로`;}
  }
}

// A coach card names its hand with the viewer's cards and board when the
// replay is ready, and links straight to that replay.
function coachReplay(handNo) {
  const replay = ui.handReplays?.[handNo];
  if (!replay || replay.unavailable === true || ['REPLAY_NOT_COMPLETED', 'REPLAY_UNAVAILABLE'].includes(replay.reason)) return null;
  return { cards: replay.holes?.[viewerId(ui.view)] ?? [], board: replay.board ?? [] };
}

function paintCoach() {
  const list = $('coach-list');
  const replays = ui.coach.map((note) => coachReplay(note.handNo));
  const signature=JSON.stringify([ui.coach, replays]);
  if(list._signature===signature)return;
  list._signature=signature;
  if (!ui.coach.length) {
    list.replaceChildren(el('div', 'coach-empty', '핸드가 끝나면 코칭이 쌓입니다.'));
    return;
  }
  list.replaceChildren();
  for (const [index, note] of ui.coach.entries()) {
    const box = el('div', 'coach-note');
    if (note.unavailable) box.classList.add('is-unavailable');
    const head = el('div', 'coach-head');
    head.append(el('div', 'coach-hand', `핸드 ${note.handNo}`));
    const replay = replays[index];
    if (replay && (replay.cards.length || replay.board.length)) {
      const cards = el('span', 'coach-cards');
      cards.setAttribute('role', 'group');
      cards.setAttribute('aria-label', [replay.cards.length ? `내 카드 ${replay.cards.map(code => cardLabel(formatCard(code))).join(', ')}` : '', replay.board.length ? `보드 ${replay.board.map(code => cardLabel(formatCard(code))).join(', ')}` : ''].filter(Boolean).join(' · '));
      for (const code of replay.cards) cards.append(miniCard(code));
      if (replay.cards.length && replay.board.length) cards.append(el('span', 'coach-cards-sep', '·'));
      for (const code of replay.board) cards.append(miniCard(code));
      head.append(cards);
    }
    box.append(head, el('div', 'coach-text', note.text ?? ''));
    if (replay) {
      const open = el('button', 'coach-replay', '복기에서 보기');
      open.type = 'button';
      open.addEventListener('click', () => openReplay(note.handNo));
      box.append(open);
    }
    list.append(box);
  }
}

function detailKey(item) { return `${item.evaluationId}:${item.detailSha256}`; }

async function loadTrainingDetail(item) {
  const key = detailKey(item);
  if (detailLoading.has(key) || detailCache.has(key)) return;
  detailLoading.add(key);
  detailErrors.delete(key);
  try {
    const params = new URLSearchParams({ token, ref: item.detailRef });
    const response = await (appGameId ? appFetch(`training-detail?${new URLSearchParams({ref:item.detailRef})}`) : fetch(`/api/training-detail?${params}`));
    if (!response.ok) throw new Error('DETAIL_UNAVAILABLE');
    const payload = await response.json();
    const verifiedDetail = await verifyTrainingDetail(item, payload.detail);
    if (!verifiedDetail) throw new Error('DETAIL_UNVERIFIED');
    detailCache.set(key, verifiedDetail);
  } catch { detailErrors.add(key); }
  finally { detailLoading.delete(key); paintTraining(); }
}

function paintTraining() {
  const list = $('training-list');
  if (!list) return;
  const panel = $('panel-training');
  const scroll = { list: list.scrollTop, panel: panel.scrollTop };
  if (!ui.training.length) {
    list.replaceChildren(el('div', 'coach-empty', '핸드가 끝나면 결정 리뷰가 쌓입니다.'));
    return;
  }
  for (const empty of list.querySelectorAll('.coach-empty')) empty.remove();
  const group = trainingExcludedGroup(list);
  const excludedList = group.querySelector('.training-excluded-list');
  const excluded = ui.training.filter(trainingExcluded);
  if (excluded.length < ui.training.length) list.querySelector('.training-none')?.remove();
  else if (!list.querySelector('.training-none')) list.prepend(el('div', 'training-none', '기준표로 평가한 결정이 아직 없습니다. 아래 집계 제외 결정은 기록으로만 남습니다.'));
  group.hidden = !excluded.length;
  const postflop = excluded.filter((item) => ['flop', 'turn', 'river'].includes(item.street) || String(item.spotKey ?? '').startsWith('postflop-')).length;
  group.querySelector('.training-excluded-count').textContent = `기준표 밖·집계 제외 결정 ${excluded.length}개${postflop ? ` (포스트플랍 ${postflop})` : ''}`;
  const existing = new Map([...list.querySelectorAll('[data-evaluation-id]')].map((node) => [node.dataset.evaluationId, node]));
  for (const item of ui.training) {
    const key = detailKey(item);
    let box = existing.get(item.evaluationId);
    const card = formatTrainingCard(item, { verifiedDetail: detailCache.get(key) });
    if (!box) {
      box = el('details', 'training-card');
      box.dataset.evaluationId = item.evaluationId;
      box.addEventListener('toggle', () => {
        if (box.open) void loadTrainingDetail(ui.training.find((row) => row.evaluationId === box.dataset.evaluationId));
      });
      box.append(el('summary', 'training-summary'), el('div', 'training-body'));
    }
    const home = trainingExcluded(item) ? excludedList : list;
    if (box.parentNode !== home) {if (home === list) list.insertBefore(box, group); else excludedList.append(box);}
    existing.delete(item.evaluationId);
    const signature = JSON.stringify([card, authenticatedStudyUrl, detailErrors.has(key)]);
    if (box._signature === signature) continue;
    box._signature = signature;
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    box.classList.toggle('is-unsupported', item.status === 'unsupported');
    box.classList.toggle('is-forced', card.forced);
    box.querySelector('summary').replaceChildren(
      el('div', 'training-title', card.title), el('div', 'training-choice', card.choice),
      el('div', 'training-rec', card.recommendation),
      el('div', 'training-grade', card.forced ? card.note : (card.gradeLabel || card.note)),
    );
    const body = box.querySelector('.training-body');
    body.replaceChildren();
    if (card.note && !card.forced) body.append(el('div', 'training-note', card.note));
    if (card.exploit) body.append(el('div', 'training-exploit', card.exploit));
    if (card.explanation) body.append(el('div', 'training-explain', card.explanation === 'unavailable' ? '설명을 준비하지 못했습니다.' : card.explanation));
    body.append(el('div', 'training-source', [card.source, card.sourceLabel].filter(Boolean).join(' · ')));
    if (detailErrors.has(key)) {
      const retry = el('button', 'btn btn-ghost', '출처 확인 다시 시도');
      retry.type = 'button'; retry.dataset.focus = 'source-retry';
      retry.addEventListener('click', () => void loadTrainingDetail(item));
      body.append(el('p', 'training-note', '검증된 상세 근거를 불러오지 못했습니다.'), retry);
    }
    if (authenticatedStudyUrl) {
      const href = studyLink(authenticatedStudyUrl, card.practiceTarget ? { mode: 'free', ...card.practiceTarget } : {});
      if (href) {
        const link = el('a', 'study-link', card.practiceTarget ? '이 상황 연습하기' : '학습실에서 지원 상황 보기');
        link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.dataset.focus = 'practice';
        body.append(link);
      }
    }
    if (focused) box.querySelector(`[data-focus="${focused}"]`)?.focus({ preventScroll: true });
    if (box.open && !detailCache.has(key) && !detailErrors.has(key)) void loadTrainingDetail(item);
  }
  for (const node of existing.values()) node.remove();
  if (list.lastElementChild !== group) list.append(group);
  list.scrollTop = scroll.list;
  panel.scrollTop = scroll.panel;
}

// Decisions outside the reference table, forfeited by the watchdog, or scored
// against a synthetic source are records, not assessments: one folded summary
// row instead of a card each.
function trainingExcluded(item) {
  return excludedFromAssessment(item);
}

function trainingExcludedGroup(list) {
  let group = list.querySelector('.training-excluded');
  if (group) return group;
  group = el('div', 'training-excluded');
  const toggle = el('button', 'training-excluded-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'training-excluded-list');
  toggle.append(el('span', 'training-excluded-count'), el('span', 'training-excluded-hint', '펼치기'));
  toggle.addEventListener('click', () => setTrainingExcludedOpen(toggle.getAttribute('aria-expanded') !== 'true'));
  const items = el('div', 'training-excluded-list');
  items.id = 'training-excluded-list';
  items.hidden = true;
  group.append(toggle, items);
  list.append(group);
  return group;
}

function setTrainingExcludedOpen(open) {
  const group = $('training-list')?.querySelector('.training-excluded');
  if (!group) return;
  group.querySelector('.training-excluded-toggle').setAttribute('aria-expanded', String(open));
  group.querySelector('.training-excluded-hint').textContent = open ? '접기' : '펼치기';
  group.querySelector('.training-excluded-list').hidden = !open;
}

let openReplayHandNo = null;

function seatNames() {
  const names = { user: '나' };
  for (const seat of ui.view?.seats ?? []) {
    names[seat.playerId] = seat.playerId === viewerId(ui.view) ? '나' : (seat.name ?? seat.playerId);
  }
  return names;
}

function replayViewFor(handNo) {
  const replay = ui.handReplays?.[handNo]
    ?? { handNo, unavailable: true, reason: 'REPLAY_NOT_COMPLETED' };
  return formatReplay(replay, {
    names: seatNames(),
    coachNote: ui.coach.find((note) => note.handNo === handNo),
    trainingItems: ui.training.filter((item) => item.handNo === handNo),
  });
}

// Replayer state survives repaints (coach updates, unit changes) of the same
// hand. Cursor, speed and the one autoplay timer live in the shared controller
// (replay-controller.js, the same one the replay library uses); the live table
// keeps its full-replay defaults: no pause before decisions.
let replayUi = { speed: 1, listOpen: false };
let replayController = null;
let replayMount = null;

function stopReplayPlayback() {
  replayController?.pause();
}
function disposeReplayController() {
  replayController?.dispose();
  replayController = null;
}

function openStudyCard(evaluationId) {
  closeReplay();
  openPanel('training');
  const card = document.querySelector(`[data-evaluation-id="${evaluationId}"]`);
  if (card?.closest('.training-excluded')) setTrainingExcludedOpen(true);
  if (card instanceof HTMLDetailsElement) card.open = true;
  card?.scrollIntoView({ block: 'nearest' });
  card?.querySelector('summary')?.focus({preventScroll:true});
}

// The text replay: the fallback when the record cannot be drawn, and the
// "목록 보기" view beside the visual replayer.
function replayList(view) {
  const bb = view.header.blinds?.[1] ?? null;
  const list = el('div', 'replay-list');
  const board = el('div', 'replay-board');
  for (const code of view.header.board) board.append(miniCard(code));
  if (view.header.board.length) list.append(board);
  for (const street of view.streets) {
    const block = el('section', 'replay-street');
    block.append(el('h2', 'replay-street-name', street.label));
    for (const row of street.rows) {
      const line = el('div', 'replay-row');
      const who = [row.name, row.position].filter(Boolean).join(' · ');
      line.append(el('span', 'replay-name', who));
      line.append(el('span', `replay-act is-${row.verb}`, row.verbLabel ?? row.verb));
      if (row.amount != null) line.append(el('span', 'replay-amount num', amountText(row.amount,bb)));
      if (row.pot != null) line.append(el('span', 'replay-pot num', `팟 ${amountText(row.pot,bb)}`));
      if (row.cards) {
        const cards = el('span', 'replay-cards');
        for (const code of row.cards) cards.append(miniCard(code));
        line.append(cards);
      }
      if (row.reasonText) line.append(el('div', 'replay-reason', row.reasonText));
      if (row.noteText) line.append(el('div', 'replay-note', row.noteText));
      if (row.coach?.status === 'ready') {
        const coach = el('div', 'replay-coach');
        coach.append(el('div', 'replay-coach-line', `왜: ${row.coach.why}`));
        coach.append(el('div', 'replay-coach-line', `결과: ${row.coach.outcome}`));
        coach.append(el('div', 'replay-coach-line', `대안: ${row.coach.alternative}`));
        line.append(coach);
      } else if (row.coach?.message) {
        line.append(el('div', 'replay-coach is-pending', row.coach.message));
      }
      if (row.study?.evaluationId) {
        const link = el('button', 'replay-study', '학습 카드');
        link.type = 'button';
        link.dataset.studyId=row.study.evaluationId;
        link.dataset.focusKey=`list-study-${row.study.evaluationId}`;
        link.addEventListener('click', () => openStudyCard(row.study.evaluationId));
        line.append(link);
      }
      block.append(line);
    }
    list.append(block);
  }
  return list;
}

function paintReplay() {
  const overlay = $('replay-overlay');
  if (!overlay) return;
  if (openReplayHandNo == null) {
    overlay.hidden = true;
    return;
  }
  overlay.hidden = false;
  const view = replayViewFor(openReplayHandNo);
  const title = $('replay-title');
  const disclaimer = $('replay-disclaimer');
  const body = $('replay-body');
  const replay = ui.handReplays?.[openReplayHandNo];
  // The report reads the hand again: its equity is this replay's while the stacks are the same.
  const stacksOf = (row) => JSON.stringify([row?.startStacks, row?.endStacks].map((stacks) => Object.entries(stacks ?? {}).sort()));
  const equity=participantMode?null:report?.equity?.find((row)=>row.handNo===openReplayHandNo&&stacksOf(row)===stacksOf(replay))??null;
  const ante = anteOf(replay);
  const signature=JSON.stringify([view,displayUnit,replayUi.listOpen,equity,ante]);
  if(body._signature===signature){replayMount?.paint();return;}
  body._signature=signature;
  const scroll=body.scrollTop;
  // The timeline scrolls on its own; a rebuild (coach note, unit, list toggle) keeps its place.
  const timelineScroll=body.querySelector('.replayer-timeline')?.scrollTop ?? null;
  const active=body.contains(document.activeElement) ? document.activeElement : null;
  const focusKey=active?.dataset.focusKey ?? null;
  const focusedStudy=active?.dataset.studyId ?? null;
  body.replaceChildren();
  replayMount=null;
  if (view.kind === 'marker') {
    disposeReplayController();
    title.textContent = `핸드 ${view.handNo ?? openReplayHandNo} 복기`;
    disclaimer.textContent = '';
    body.append(el('p', 'replay-marker', view.message));
    return;
  }
  title.textContent = `핸드 ${view.header.handNo} 복기`;
  disclaimer.textContent = `${view.header.disclaimer}. ${view.header.reliability}`;
  const meta = el('div', 'replay-meta');
  if (view.header.blinds) {
    meta.append(el('span', 'replay-blinds', `블라인드 ${formatChip(view.header.blinds[0])}/${formatChip(view.header.blinds[1])}`));
  }
  const names = seatNames();
  if (ante) meta.append(el('span', 'replay-ante', `앤티 ${formatChip(ante)}`));
  if (equity) meta.append(el('span', 'replay-equity', `내 상금 지분 ${shareText(equity.start, 1)} → ${shareText(equity.end, 1)}`));
  if (typeof replay?.button === 'string') meta.append(el('span', 'replay-button', `버튼 ${names[replay.button] ?? replay.button}`));
  if (view.header.winners.length) {
    meta.append(el('span', 'replay-winners', `승자 ${view.header.winners.join(', ')}`));
  }
  body.append(meta);
  const model = buildReplaySteps(replay, { seatOrder: replaySeatOrder(replay, (ui.view?.seats ?? []).map((seat) => seat.playerId)) });
  if (model.ok) {
    const viewer = viewerId(ui.view) ?? 'user';
    if (replayController) replayController.rebind(model.steps);
    else {
      replayController = createReplayController({
        steps: model.steps, viewer, perspective: 'full', speed: replayUi.speed, onChange: () => replayMount?.paint(),
      });
    }
    const bb = view.header.blinds?.[1] ?? null;
    const nameOf = (playerId) => names[playerId] ?? (playerId === 'user' ? '나' : playerId);
    replayMount = mountReplayer(body, {
      projector: createProjector({ perspective: 'full', replay, model, view, viewer, name: nameOf }),
      amount: (value) => amountText(value, bb),
      short: (value) => formatAmount(value, bb, displayUnit).primary,
      state: () => ({ ...replayController.state(), controls: replayController.controls() }),
      onStep: (index) => replayController.setStep(index),
      onPlay: () => replayController.togglePlay(),
      onSpeed: (speed) => { replayUi.speed = speed; replayController.setSpeed(speed); },
      onStudy: openStudyCard,
    });
    const timeline = replayMount.root.querySelector('.replayer-timeline');
    if (timeline && timelineScroll !== null) timeline.scrollTop = timelineScroll;
    const toggle = el('button', 'btn btn-ghost replayer-list-toggle', replayUi.listOpen ? '목록 닫기' : '목록 보기');
    toggle.type = 'button';
    toggle.dataset.focusKey = 'list-toggle';
    toggle.setAttribute('aria-expanded', String(replayUi.listOpen));
    toggle.addEventListener('click', () => { replayUi.listOpen = !replayUi.listOpen; paintReplay(); });
    body.append(toggle);
    if (replayUi.listOpen) body.append(replayList(view));
  } else {
    disposeReplayController();
    body.append(el('p', 'replay-marker replay-fallback', '이 핸드는 기록된 숫자로 테이블을 다시 그릴 수 없어 목록으로 보여 드립니다.'));
    body.append(replayList(view));
  }
  if (view.coachSummary) body.append(el('p', 'replay-summary', view.coachSummary));
  body.scrollTop=scroll;
  const restore=(focusKey && [...body.querySelectorAll('[data-focus-key]')].find((node)=>node.dataset.focusKey===focusKey))
    ?? (focusedStudy && [...body.querySelectorAll('[data-study-id]')].find((node)=>node.dataset.studyId===focusedStudy));
  restore?.focus({preventScroll:true});
}

function openReplay(handNo) {
  disposeReplayController();
  replayUi = { speed: replayUi.speed, listOpen: false };
  // A new hand starts from the top: nothing of the previous replay carries over.
  $('replay-body')._signature = null;
  $('replay-body').replaceChildren();
  $('replay-body').scrollTop = 0;
  openReplayHandNo = handNo;
  paintReplay();
  dialogs.open($('replay-overlay'),closeReplay);
}

function closeReplay() {
  disposeReplayController();
  openReplayHandNo = null;
  replayMount = null;
  const overlay = $('replay-overlay');
  if (overlay) overlay.hidden = true;
  if(dialogs.active===overlay)dialogs.close();
}


const terminalRecord=new URLSearchParams(location.search).get('terminal')==='1';
let finalSummary=null,summaryPhase=null,summaryLoading=false,summaryVersion=0,finalPanelKey=null,reviewSeen;
async function loadFinalSummary() {
  if(finalSummary || summaryLoading || !appGameId)return;
  const ended=!!(ui.sessionEnded||terminalRecord);
  if(summaryPhase===ended)return;
  summaryPhase=ended;summaryLoading=true;
  try {
    for(let attempt=0;attempt<4;attempt++) {
      if(attempt)await new Promise(resolve=>setTimeout(resolve,2500));
      try {
        const response=await appFetch('summary',{signal:AbortSignal.timeout(8000)});
        if(!response.ok)throw new Error('SUMMARY_UNAVAILABLE');
        finalSummary=await response.json();summaryVersion++;paintReview(ui.view);return;
      } catch { /* Bounded retries retain the public-view fallback. */ }
    }
  } finally {
    summaryLoading=false;
    // Ending can open the state gate while the initial bounded series is in flight.
    if(!finalSummary && !!(ui.sessionEnded||terminalRecord)!==ended)void loadFinalSummary();
    // No summary came: the ranking that waited for it falls back to the view's.
    if(!finalSummary)paintReview(ui.view);
  }
}
// Each review heading becomes a section the reader can fold; the practice plan
// for the next game stays open, stands out, and links to the study room.
function foldReviewSections(review) {
  const children=[...review.childNodes];let section=null;
  review.replaceChildren();
  for(const child of children){
    if(child.nodeName==='H2'){
      const practice=/다음 게임에서 연습할 것/.test(child.textContent);
      section=document.createElement('details');section.className=`review-section${practice?' is-practice':''}`;
      section.open=practice||!review.querySelector('details');
      const summary=document.createElement('summary');summary.append(...child.childNodes);section.append(summary);
      review.append(section);
      if(practice&&authenticatedStudyUrl&&!participantMode){const link=document.createElement('a');link.className='study-link review-practice-link';link.href=authenticatedStudyUrl;link.target='_blank';link.rel='noopener noreferrer';link.textContent='학습실에서 연습하기';section._cta=link;}
      continue;
    }
    (section??review).append(child);
  }
  for(const details of review.querySelectorAll('details.is-practice'))if(details._cta)details.append(details._cta);
}
// The final screen waits while the game's last hand is held on the table. A
// finished game's record (opened for its result) never waits.
function finalHolding(view) {
  return !terminalRecord && finalResultHolding({view,result:ui.handResult,hold:ui.resultHold,now:Date.now()+serverOffsetMs,revealedHandNo:finalRevealedHand});
}
function finalState(view) {
  // The app's record is over once its answer is in (openRecord): a repaint before that (the display unit) opens nothing.
  return finalScreen({view,sessionEnded:ui.sessionEnded,terminal:terminalRecord&&!appGameId,review:ui.review,holding:finalHolding(view)});
}
// The hold running out opens the final screen without waiting for another frame.
function settleFinalHold() {
  if(!finalHeld || finalHolding(ui.view))return;
  settleLastResult(ui.view);paintReview(ui.view);
}
function paintReview(view) {
  finalHeld=finalHolding(view);
  const state=finalState(view);
  const overlay=$('review-overlay'),reopen=$('review-reopen');
  reopen.hidden=!state.open;
  reopen.textContent='결과 다시 보기'+(overlay.dataset.dismissed==='true' && ui.review && ui.review!==reviewSeen?' ·':'');
  if(state.open)void loadFinalSummary();
  // The quiz belongs to one final screen: when the screen is gone (a new game on this page) it starts over.
  else if(quiz.phase!=='idle'&&quiz.phase!=='loading')Object.assign(quiz,{phase:'idle',questions:[],state:null,error:'',painted:null});
  const show=state.open && overlay.dataset.dismissed!=='true' && (!dialogs.active || dialogs.active===overlay);
  overlay.hidden=!show;
  if(!show){if(dialogs.active===overlay)dialogs.close();return;}
  reviewSeen=ui.review;
  if(dialogs.active!==overlay)dialogs.open(overlay,()=>{overlay.dataset.dismissed='true';dialogs.close();});
  const result=$('review-result');
  const title=view?.result==='win'?'우승':view?.result==='lose'?'패배':view?.result==='abort'?'중도 종료':'세션 완료';
  result.textContent=title+(Number.isSafeInteger(finalSummary?.handCount)?` · 완료 ${finalSummary.handCount}핸드`:'');
  result.classList.toggle('is-win',view?.result==='win');result.classList.toggle('is-lose',view?.result==='lose');
  const spectator=isSpectating(view),viewer=spectator?null:viewerId(view);
  // The final ranking takes the HUD's places only when they are this view's.
  const prizes=standings(view)&&hudFits(view)?standings(view):null;
  // A HUD without a tournament's places says that this game records none: nothing to wait for.
  const pending=summaryLoading&&!finalSummary&&!(hud&&!hud.tournament);
  const key=JSON.stringify([summaryVersion,view?.handNo,view?.seats,view?.sessionNet,viewer,ui.log.length,Object.keys(ui.handReplays),ui.lastHandResult?.key,ui.lastHandResult?.myNet,displayUnit,prizes,pending]);
  if(key!==finalPanelKey){
    finalPanelKey=key;
    paintFinalPanel($('final-summary'),{summary:finalSummary,view,viewer,standings:prizes,pending,
      onReplay:participantMode||spectator?null:handNo=>{if(!ui.handReplays[handNo])return;overlay.dataset.dismissed='true';dialogs.close();openReplay(handNo);},
      canReplay:handNo=>!!ui.handReplays[handNo]});
    const last=$('final-last-hand');last.replaceChildren();
    const hand=ui.lastHandResult;
    last.hidden=!hand;
    if(hand){
      // The hand's own blinds and the chosen unit, as on the live strip and the recap.
      const card=el('div','hand-result is-recap');
      renderHandResultCard(card,hand,{playerName,unit:displayUnit});
      last.append(el('h2','','마지막 핸드'),card);
    }
  }
  const section=$('final-review-section');section.hidden=participantMode||spectator;
  if(ui.review)void loadReveal();
  paintReveal(participantMode||spectator);
  const review=$('review-body');
  const source=ui.review??(state.review!=='pending'&&report?.hands?`report:${report.hands}:${report.checks.length}`:state.review);
  if(review._source!==source){
    const scroll=review.scrollTop;
    if(ui.review){review.innerHTML=renderMarkdown(reviewBody(ui.review));foldReviewSections(review);}
    else if(state.review!=='pending'&&report?.hands){
      // A game ended without a review (stopped early) still gets the host's
      // deterministic process checks.
      const list=el('ul','process-report-list');
      for(const line of report.checks)list.append(el('li','',line.replace(/^-\s*/,'')));
      if(!report.checks.length)list.append(el('li','','눈에 띄는 과정 점검 항목이 없습니다.'));
      review.replaceChildren(el('p','',`종합 리뷰 없이 끝난 게임입니다. 완료 ${report.hands}핸드의 엔진 계산 점검입니다.`),list);
    }
    else review.textContent=state.review==='pending'?'종합 리뷰 생성 중… 보통 1~4분':'종합 리뷰가 없습니다';
    review._source=source;review.scrollTop=scroll;
  }
  const study=$('final-study');study.hidden=!authenticatedStudyUrl||participantMode||spectator;
  if(!study.hidden)study.href=authenticatedStudyUrl;
  // The daily review queue of the study room, one click away (the run starts there).
  const reviewHref=study.hidden?null:studyLink(authenticatedStudyUrl,{mode:'daily'});
  const reviewLink=$('final-study-review');reviewLink.hidden=!reviewHref;
  if(reviewHref)reviewLink.href=reviewHref;
  paintFinalQuiz(participantMode||spectator);
}

// End-of-game review quiz: this game's own compared preflop spots, asked again. Only on the
// host's local table of a game that ended here (not a participant, a spectator, the remote
// host or a past record), and only after the host asks for it. Each answer goes to the app
// server, which records the spot as a chart view in the study store before it sends the
// reference (and records a mistake-bank review for a due item); a refused answer shows none.
const quiz={phase:'idle',questions:[],state:null,error:'',painted:null};
const quizPool=()=>quizCandidates(ui.training,{titleOf:item=>formatTrainingCard(item).title});
function paintFinalQuiz(hidden) {
  const section=$('final-quiz');
  const allowed=!hidden&&Boolean(appGameId)&&!remoteHostTable&&!terminalRecord;
  const count=allowed?quizPool().length:0;
  if(!allowed||(!count&&quiz.phase==='idle')){section.hidden=true;return;}
  section.hidden=false;
  const key=`${quiz.phase}:${count}:${quiz.error}`;
  if(quiz.painted===key)return;
  quiz.painted=key;
  const status=$('final-quiz-status'),start=$('final-quiz-start'),body=$('final-quiz-body');
  start.hidden=!['idle','error'].includes(quiz.phase);
  start.textContent=quiz.phase==='error'?'다시 열기':'복습 문제 열기';
  if(quiz.phase==='idle')status.textContent=`이번 게임에서 기준표와 비교된 결정 ${count}개를 다시 풀어 봅니다. ${QUIZ_NOTE}`;
  else if(quiz.phase==='loading')status.textContent='복습 문제를 준비하고 있습니다…';
  else if(quiz.phase==='error')status.textContent=quiz.error;
  else if(quiz.phase==='empty')status.textContent='지금 열 수 있는 복습 문제가 없습니다.';
  else status.textContent=QUIZ_NOTE;
  if(quiz.phase==='open')quiz.state=paintQuiz(body,quiz.questions,{doc:document,state:quiz.state??undefined,submit:submitQuizAnswer,onRefused:quizRefused}).state;
  else body.replaceChildren();
}
async function submitQuizAnswer(question,action) {
  try {
    const response=await appFetch('quiz-answer',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({spotKey:question.spotKey,handClass:question.handClass,action}),signal:AbortSignal.timeout(8000)});
    const answer=await response.json().catch(()=>null);
    return response.ok&&answer?.ok===true?{ok:true,body:answer}:{ok:false,code:answer?.code};
  } catch {return {ok:false,code:undefined};}
}
// The asked set or the game changed: only reopening helps, so the quiz goes back to its open button.
function quizRefused(code) {
  if(!quizNeedsReopen(code)||quiz.phase!=='open')return;
  Object.assign(quiz,{phase:'error',error:quizAnswerErrorText(code),questions:[],state:null});
  paintFinalQuiz(false);
}
async function openFinalQuiz() {
  if(quiz.phase==='loading'||quiz.phase==='open')return;
  const candidates=quizPool();
  if(!candidates.length)return;
  quiz.phase='loading';paintFinalQuiz(false);
  try {
    const response=await appFetch('quiz',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(quizRequest(candidates)),signal:AbortSignal.timeout(8000)});
    const answer=await response.json().catch(()=>null);
    if(!response.ok){quiz.phase='error';quiz.error=quizErrorText(answer?.code);}
    else {quiz.questions=quizQuestions(candidates,answer);quiz.state=null;quiz.phase=quiz.questions.length?'open':'empty';}
  } catch {quiz.phase='error';quiz.error=quizErrorText();}
  paintFinalQuiz(false);
}

function paint({ keepMotion = false } = {}) {
  painting = true; keepingMotion = keepMotion;
  try { paintFrame(); }
  finally { painting = false; keepingMotion = false; }
  if (pendingAward) { const winners = pendingAward; pendingAward = null; motion.playAward(winners, { table: $('table') }); }
}

function paintFrame() {
  const view = ui.view;
  void loadInsights(view);
  ui.handPrior=captureHandPrior(ui.handPrior,{view,log:ui.log,viewer:viewerId(view)});
  ui.handResult=updateHandResult(ui.handResult,{view,log:ui.log,viewer:viewerId(view),prior:ui.handPrior});
  ui.lastHandResult=trackLatestResult(ui.lastHandResult,{log:ui.log,view,viewer:viewerId(view),prior:ui.handPrior});
  const spectator = isSpectating(view);
  document.body.classList.toggle('spectator-mode', spectator);
  const banner = $('spectator-banner');
  banner.hidden = !spectator;
  // What the room chose to show spectators (issue 430): `public` only when the server says so.
  banner.textContent = view?.gameOver ? '게임이 종료되었습니다.' : view?.spectatorCards === 'public' ? '관전 중 · 공개된 카드만 표시' : '관전 중 · 모든 카드 실시간 공개';
  for (const name of ['coach','training']) {
    $(`tab-${name}`).hidden = spectator || participantMode;
    $(`panel-${name}`).hidden = spectator || participantMode || selectedTab !== name;
  }
  if (spectator && ['coach','training'].includes(selectedTab)) selectTab('log');
  paintTop(view);
  paintPots(view);
  paintSeats(view);
  paintHandResult();
  paintTurnDeadline();
  paintThinking(view);
  paintPlateThinking();
  paintActionBar(view);
  settleSheet();
  // Off the phone layout the records sheet does not exist; a hidden page gets the
  // media query's change event late, so each paint also settles it.
  if (sideOpen && !compactLayout()) setSideOpen(false, { focus: false });
  settleLastResult(view);
  paintHint();
  paintLog();
  const coachScroll = $('panel-coach').scrollTop;
  paintCoach();
  $('panel-coach').scrollTop = coachScroll;
  paintTraining();
  paintUnread();
  paintReview(view);
  if (openReplayHandNo != null) paintReplay();
  shellEmbed.send(shellContext(view));
  // Motion runs over the painted DOM; a new view ends whatever was still moving.
  if (view !== motionFrame?.view) {
    const frame = { view, revealed: Object.keys(revealedCards().map) };
    if (!keepingMotion) motion.play(diffViews(motionFrame, frame, motionInput), { table: $('table') });
    motionFrame = frame;
  }
  const seatedLive = !ui.sessionEnded && !spectator && Boolean(view?.seats?.some((seat) => seat.playerId === viewerId(view) && !seat.out));
  onboarding.offer({
    myTurn: seatedLive && Boolean(view?.legal) && view.legal.toAct === viewerId(view),
    deadline: Boolean(ui.turnDeadline),
    seated: seatedLive,
  });
}

function upsertHandReplays(rows, replace) {
  if (replace) ui.handReplays = Object.create(null);
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (row && Number.isInteger(row.handNo)) ui.handReplays[row.handNo] = row;
  }
}

function mergeAnnotationOntoCards(ann) {
  const at = ui.training.findIndex((existing) => existing.evaluationId === ann.evaluationId);
  if (at === -1) return;
  ui.training[at] = applyTrainingAnnotation(ui.training[at], ann);
}

function paintTurnDeadline() {
  const deadline = ui.turnDeadline;
  const now=Date.now()+serverOffsetMs;
  const text = formatTurnDeadline(deadline, now);
  const seconds = deadline ? Math.ceil((Date.parse(deadline.at) - now) / 1000) : null;
  const urgent = seconds !== null && seconds > 0 && seconds <= 10;
  const label = $('turn-deadline');
  if (label) {label.hidden = !text;label.textContent = text ?? '';label.classList.toggle('is-urgent', urgent);}
  for (const node of document.querySelectorAll('.plate-deadline')) {
    node.textContent = text ?? '';node.hidden = !text;node.classList.toggle('is-urgent', urgent);
  }
  const key = deadline ? `${deadline.decisionId}:${deadline.at}` : null;
  if (renderedDeadlineKey !== key) {
    renderedDeadlineKey=key;announcedDeadline=null;
    const announcement=$('turn-announcement');if(announcement)announcement.textContent='';
  }
  if (urgent && viewerId(ui.view) === ui.view?.toAct && announcedDeadline !== key) {
    announcedDeadline = key;
    const announcement=$('turn-announcement');
    if(announcement)announcement.textContent = `행동 제한 시간이 ${seconds}초 남았습니다.`;
  }
}
setInterval(()=>{
  paintTurnDeadline();paintThinking(ui.view);if(typeof paintPlateThinking==='function')paintPlateThinking();
  if(ui.levelClock){paintLevelLeft();shellEmbed.send(shellContext(ui.view));}
}, 1000);

function renderSnapshot(snap) {
  // Initial load, reconnect, and terminal records jump; they never animate or award.
  // A read of the revision already shown (the action controller reconciles
  // right after the user's own decision leaves the view) is not a jump: the
  // motion it would end — often the award of the hand that action ended — goes on.
  const sameRevision = ui.view != null && Number.isInteger(snap.revision) && snap.revision === revision;
  if (!sameRevision) { motionInput = { source: 'snapshot', contiguous: false }; awardBaseline = null; }
  ui.resultHold=snap.resultHold ?? null;
  ui.levelClock=snap.levelClock ?? null;
  ui.turnDeadline = retainTurnDeadline(ui.turnDeadline, snap.turnDeadline ?? null, ui.view, snap.view);
  const becameSpectator = !isSpectating(ui.view) && isSpectating(snap.view);
  if (isSpectating(snap.view)) {
    actionController?.disconnect(); actionController = null;
    // #403: the last decision's notice is not the spectator's (spectator mode hides the status row,
    // not the notice beside it), and the detached controller paints nothing more (onState).
    const notice = $('action-notice'); if (notice) { notice.textContent = ''; notice.hidden = true; }
    pendingAction = true; lastDecisionId = null;
    $('intent-note').value = '';
    if (becameSpectator && ui.view?.viewer != null) $('seat-announcement').textContent = '탈락하여 관전으로 전환되었습니다.';
  }
  ui.hint=hintState.accept(snap.hint,snap.view,hintRequests.get(snap)??{generation:-1});
  ui.view = snap.view ?? null;
  ui.log = Array.isArray(snap.log) ? snap.log.slice() : [];
  ui.coach = Array.isArray(snap.coach) ? snap.coach.slice() : [];
  ui.training = Array.isArray(snap.training) ? snap.training.slice() : [];
  ui.trainingAnnotations = Array.isArray(snap.trainingAnnotations)
    ? snap.trainingAnnotations.slice()
    : [];
  for (const ann of ui.trainingAnnotations) mergeAnnotationOntoCards(ann);
  ui.review = snap.review;
  upsertHandReplays(snap.handReplays, true);
  // The study service is loopback-only: a remote host page has no working study link.
  authenticatedStudyUrl = participantMode || remoteHostTable ? null : studyLink(snap.studyUrl);
  const study = $('study-open');
  study.hidden = !authenticatedStudyUrl;
  if (authenticatedStudyUrl) study.href = authenticatedStudyUrl;
  else study.removeAttribute('href');
  paint({ keepMotion: sameRevision });
}

function render(m, contiguous = true) {
  motionInput = { source: 'live', contiguous };
  if(m.resultHold!==undefined)ui.resultHold=m.resultHold;
  else if(m.view && (m.view.handInProgress || m.view.handNo!==ui.resultHold?.handNo))ui.resultHold=null;
  // Present with a view: the clock now (null clears it); absent: unchanged.
  if(m.levelClock!==undefined)ui.levelClock=m.levelClock;
  ui.turnDeadline = retainTurnDeadline(ui.turnDeadline, m.turnDeadline, ui.view, m.view ?? ui.view);
  ui.hint=hintState.accept(m.hint,m.view??ui.view,{generation:m.hintGeneration??-1,canRestore:m.hint?.status==='supported'&&m.revision>revisionAtHintClear});
  if (m.view !== undefined) {
    const previous=new Map((ui.view?.seats??[]).map(s=>[s.playerId,s.out]));
    const eliminated=m.view?.mode==='cash-training'?[]:(m.view?.seats??[]).filter(s=>s.out===true&&previous.get(s.playerId)===false);
    if(eliminated.length)$('seat-announcement').textContent=eliminated.map(s=>`${s.name??s.playerId} 탈락`).join(', ');
    ui.view = m.view;
    actionController?.observe(ui.view, { revision: m.revision });
  }
  if (Array.isArray(m.events) && m.events.length) ui.log.push(...m.events);
  if (Array.isArray(m.messages) && m.messages.length) ui.log.push(...m.messages);
  if (Array.isArray(m.coach) && m.coach.length) {
    if (!panelInView('coach')) {
      unread.coach += m.coach.length;
      const fresh = m.coach.filter((note) => !note.unavailable && !ui.coach.some((existing) => existing.handNo === note.handNo));
      if (fresh.length) showCoachToast(fresh.at(-1).handNo);
    }
    // Notes arrive whenever their background coach finishes, not in hand order.
    for (const note of m.coach) {
      const at = ui.coach.findIndex((existing) => existing.handNo === note.handNo);
      if (at === -1) ui.coach.push(note);
      else ui.coach[at] = note;
    }
    ui.coach.sort((a, b) => (a.handNo ?? 0) - (b.handNo ?? 0));
  }
  if (Array.isArray(m.training) && m.training.length) {
    if (!panelInView('training')) unread.training += m.training.filter((item) => !trainingExcluded(item) && !ui.training.some((old) => old.evaluationId === item.evaluationId)).length;
    ui.training = mergeTrainingItems(ui.training, m.training);
    for (const ann of ui.trainingAnnotations) mergeAnnotationOntoCards(ann);
  }
  if (Array.isArray(m.trainingAnnotations) && m.trainingAnnotations.length) {
    if (!panelInView('training')) unread.training += m.trainingAnnotations.filter((ann) => !trainingExcluded(ui.training.find((item) => item.evaluationId === ann.evaluationId)) && !ui.trainingAnnotations.some((old) => old.evaluationId === ann.evaluationId && old.field === ann.field && JSON.stringify(old) === JSON.stringify(ann))).length;
    for (const ann of m.trainingAnnotations) {
      const at = ui.trainingAnnotations.findIndex((existing) => (
        existing.evaluationId === ann.evaluationId && existing.field === ann.field
      ));
      if (at === -1) ui.trainingAnnotations.push(ann);
      else ui.trainingAnnotations[at] = ann;
      mergeAnnotationOntoCards(ann);
    }
  }
  if (m.review !== undefined) {
    const overlay = $('review-overlay');
    overlay.dataset.dismissed = String(reviewDismissalAfterUpdate(
      overlay.dataset.dismissed === 'true', ui.review, m.review,
    ));
    ui.review = m.review;
  }
  if (Array.isArray(m.handReplays) && m.handReplays.length) upsertHandReplays(m.handReplays, false);
  paint();
}

async function sendAction(action, amount) {
  if (!ui.view?.legal || pendingAction) return;
  hideHint();
  const note = $('intent-note')?.value;
  await actionController?.send(action, amount === undefined ? undefined : Number(amount), note);
}

// Folding when a check is free is almost always a misclick: the first press arms
// the button, a second press on the same decision folds.
let foldArmedFor = null;
function disarmFold() {
  foldArmedFor = null;
  const btn = $('btn-fold');
  btn.textContent = '폴드';
  btn.classList.remove('is-armed');
}
function paintDecisionAid(view) {
  const box = $('decision-aid');
  if (!box) return;
  const show = currentDisplaySettings().aid !== 'off';
  const text = show ? decisionAidText(decisionAid(view, viewerId(view))) : '';
  box.hidden = !text;
  box.textContent = text;
  box.title = text ? `판단 보조(산술): ${text}` : '';
  box.setAttribute('aria-label', text ? `판단 보조: ${text}` : '판단 보조');
  // The aid takes the summary's row so the bar keeps its height; the summary
  // stays in the accessibility tree.
  $('action-bar').classList.toggle('has-aid', Boolean(text));
}
globalThis.addEventListener?.('holdem:display-learning', () => { hudKey = null; insightLoaded = null; paint(); });
$('btn-fold').addEventListener('click', () => {
  const legal = ui.view?.legal;
  if (legal?.canCheck && foldArmedFor !== legal.decisionId) {
    foldArmedFor = legal.decisionId;
    const btn = $('btn-fold');
    btn.textContent = '체크 가능 — 다시 누르면 폴드';
    btn.classList.add('is-armed');
    return;
  }
  disarmFold();
  sendAction('fold');
});
$('intent-tags').addEventListener('click', (ev) => {
  const tag = ev.target.closest('[data-tag]')?.dataset.tag;
  const input = $('intent-note');
  if (!tag || !input) return;
  const marker = `[${tag}]`;
  if (input.value.includes(marker)) return;
  const next = `${input.value.trim()} ${marker}`.trim();
  if ([...next].length > 160) return;
  input.value = next;
  ev.target.closest('[data-tag]').classList.add('is-on');
});
$('btn-check').addEventListener('click', () => sendAction('check'));
$('btn-call').addEventListener('click', () => sendAction('call'));
$('btn-raise').addEventListener('click', () => {
  const legal=ui.view?.legal;if(!legal || pendingAction)return;
  if($('raise-amount').value!==amountEditor.state.text)amountEditor.edit($('raise-amount').value,legal);
  const amount=amountEditor.submit(legal,{locked:pendingAction});
  const state=amountEditor.state;raiseTo=state.value;$('raise-amount').value=state.text;markAmountValid(!state.invalid);
  setBtnLabel($('btn-raise'),raiseLabel(raiseTo),raiseTo);
  if(amount!==null)void sendAction('raise',amount);
});
$('btn-allin-only').addEventListener('click', () => sendAction('raise', ui.view?.legal?.maxRaiseTo));

$('raise-slider').addEventListener('input', (ev) => {
  const legal = ui.view?.legal;
  if (!legal || pendingAction) return;
  setRaiseTo(amountEditor.state.unit === 'bb' ? snapRaiseTo(ev.target.value, legal, ui.view.blinds?.[1]) : ev.target.value);
  markAmountValid(true);
});

// Arrow keys on the big-blind slider step half a big blind: the native one-chip
// step would be snapped straight back to where it was.
$('raise-slider').addEventListener('keydown', (ev) => {
  const legal = ui.view?.legal;
  if (!legal || pendingAction || amountEditor.state.unit !== 'bb') return;
  const direction = ev.key === 'ArrowRight' || ev.key === 'ArrowUp' ? 1 : ev.key === 'ArrowLeft' || ev.key === 'ArrowDown' ? -1 : 0;
  if (!direction) return;
  ev.preventDefault();
  setRaiseTo(stepRaiseTo(raiseTo, legal, ui.view.blinds?.[1], direction));
  markAmountValid(true);
});

$('raise-panel').addEventListener('click', (ev) => {
  const preset = ev.target.closest('[data-preset]')?.dataset.preset;
  const legal = ui.view?.legal;
  if (!preset || !legal || pendingAction || legal.minRaiseTo > legal.maxRaiseTo) return;
  const myBet = myBetOf(ui.view);
  if (preset === 'min') setRaiseTo(legal.minRaiseTo);
  else if (preset === 'third') setRaiseTo(potRaiseTo(legal, myBet, 1 / 3));
  else if (preset === 'half') setRaiseTo(potRaiseTo(legal, myBet, 0.5));
  else if (preset === 'twothird') setRaiseTo(potRaiseTo(legal, myBet, 2 / 3));
  else if (preset === 'threequarter') setRaiseTo(potRaiseTo(legal, myBet, 0.75));
  else if (preset === 'pot') setRaiseTo(potRaiseTo(legal, myBet, 1));
  else if (preset === 'allin') setRaiseTo(legal.maxRaiseTo);
  else if (preset === 'rfi' || preset === 'threebet') {
    const amount = bbRaiseTo(legal, ui.view.blinds?.[1], preset === 'rfi' ? 2.5 : 8.5);
    if (amount !== null) setRaiseTo(amount);
  }
  markAmountValid(true);
});

// 직접 입력 — 유효 값은 전체 선택하고, 잘못된 원문과 보정 확인 상태는 보존한다.
$('raise-amount').addEventListener('focus', (ev) => {
  if(amountEditor.state.invalid || amountEditor.read(ev.target.value)!==raiseTo)return;
  ev.target.value = amountEditor.state.text;
  ev.target.select();
});

$('raise-amount').addEventListener('input', (ev) => {
  const legal = ui.view?.legal;
  if (!legal || pendingAction) return;
  const state=amountEditor.edit(ev.target.value,legal);
  markAmountValid(!state.invalid);
  if(!state.invalid)setRaiseTo(state.value,{fromInput:true});
});

$('raise-amount').addEventListener('blur', commitAmount);

$('raise-amount').addEventListener('keydown', (ev) => {
  const legal = ui.view?.legal;
  if (!legal || pendingAction) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    commitAmount();
    return;
  }
  if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
  ev.preventDefault();
  const step = ui.view?.blinds?.[1] ?? 1;
  const base = amountEditor.state.invalid ? raiseTo : (amountEditor.read(ev.target.value) ?? raiseTo);
  setRaiseTo(base + (ev.key === 'ArrowUp' ? step : -step));
  markAmountValid(true);
});

function paintUnread() {
  for (const name of ['coach', 'training']) {
    const badge = $(`unread-${name}`);
    badge.textContent = unread[name] ? `새 ${unread[name]}` : '';
    badge.hidden = !unread[name];
  }
  // The phone's records button carries the sum, so news shows with the sheet closed.
  const total = unread.coach + unread.training;
  $('unread-total').textContent = total ? String(total) : '';
  $('unread-total').hidden = !total;
  $('side-open').setAttribute('aria-label', total ? `기록 · 새 항목 ${total}개` : '기록');
}

// Phones keep the side panel in a sheet (table-mobile.css): a panel is in view
// only while the sheet is open. Elsewhere the selected tab is always in view.
let sideOpen = false;
function panelInView(name) {
  return selectedTab === name && (sideOpen || !compactLayout());
}
function setSideOpen(open, { focus = true } = {}) {
  const next = Boolean(open) && compactLayout();
  if (next === sideOpen) return;
  const side = $('side-panel');
  const hadFocus = side.contains(document.activeElement);
  sideOpen = next;
  side.classList.toggle('is-open', next);
  document.body.classList.toggle('side-open', next);
  $('side-scrim').hidden = !next;
  // The sheet covers the table, not the dock: covered seat buttons leave the tab order.
  document.querySelector('.table-wrap').inert = next;
  $('side-open').setAttribute('aria-expanded', String(next));
  if (next) {
    setOptionsExpanded(false);
    if (selectedTab in unread) unread[selectedTab] = 0;
    paintUnread();
    if (focus) $(`tab-${selectedTab}`)?.focus();
  } else if (focus && hadFocus) $('side-open').focus();
}
// Navigation to a panel (coach toast, replay → learning card, final → log):
// on a phone that also opens the sheet.
function openPanel(name) {
  selectTab(name);
  if (compactLayout()) setSideOpen(true, { focus: false });
}

function selectTab(which) {
  // A tab hidden for this viewer (coach, learning for participants) cannot be selected.
  if ($(`tab-${which}`)?.hidden) return;
  selectedTab = which;
  if (which in unread && panelInView(which)) unread[which] = 0;
  paintUnread();
  for (const name of ['log', 'coach', 'training', 'participants']) {
    const on = name === which;
    $(`tab-${name}`)?.classList.toggle('on', on);
    $(`tab-${name}`)?.setAttribute('aria-selected', String(on));
    if($(`tab-${name}`))$(`tab-${name}`).tabIndex=on?0:-1;
    const panel = $(`panel-${name}`);
    if (panel) panel.hidden = !on;
  }
}

$('tab-log').addEventListener('click', () => selectTab('log'));
$('tab-coach').addEventListener('click', () => selectTab('coach'));
$('coach-toast-open').addEventListener('click', () => {
  $('coach-toast').hidden = true;
  openPanel('coach');
  $('panel-coach').scrollIntoView?.({ block: 'nearest' });
});
$('tab-training')?.addEventListener('click', () => selectTab('training'));
$('tab-participants').addEventListener('click',()=>selectTab('participants'));
selectTab('log');
$('side-open').addEventListener('click', () => setSideOpen(!sideOpen));
$('side-close').addEventListener('click', () => setSideOpen(false));
$('side-scrim').addEventListener('click', () => setSideOpen(false));
// Esc closes the sheet unless a dialog above it owns the key (the dialog
// controller, registered first, marks the Esc it used with preventDefault).
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || ev.defaultPrevented || !sideOpen || dialogs.active || document.querySelector('dialog[open]')) return;
  ev.preventDefault();
  setSideOpen(false);
});
onCompactChange((compact) => { if (!compact) setSideOpen(false, { focus: false }); settleSheet(); });
document.querySelector('.tabs').addEventListener('keydown',ev=>{
  const tabs=['log','coach','training','participants'].filter(name=>$(`tab-${name}`)&&!$(`tab-${name}`).hidden);let index=tabs.indexOf(selectedTab);
  if(ev.key==='ArrowRight')index=(index+1)%tabs.length;
  else if(ev.key==='ArrowLeft')index=(index+tabs.length-1)%tabs.length;
  else if(ev.key==='Home')index=0;else if(ev.key==='End')index=tabs.length-1;else return;
  ev.preventDefault();selectTab(tabs[index]);$(`tab-${tabs[index]}`).focus();
});
// The turn notice in the status line has its amounts in the display unit: a change of unit writes it again where
// that changes its words, and no other words the line may show by then. The line is a live region: the same words
// written again would be said again.
function changeUnit(unit){
  const shown=turnPrompt(ui.view);
  displayUnit=unit==='chips'?'chips':'bb';
  const prompt=turnPrompt(ui.view);
  if(prompt===shown||$('action-status').textContent!==shown)return;
  $('action-status').textContent=prompt;
  // The lifted raise sheet repeats the line where the notice beside it is news.
  sheetStatusText=sheetStatusText.replace(shown,()=>prompt);paintSheetStatus();
}
$('display-unit').value=displayUnit;
$('display-unit').addEventListener('change',ev=>{
  changeUnit(ev.target.value);saveDisplaySetting('unit',displayUnit);
  paintTop(ui.view);paintPots(ui.view);paintSeats(ui.view);paintHandResult();paintActionBar(ui.view);paintLog();if(openReplayHandNo!==null)paintReplay();
});
$('seat-close').addEventListener('click',()=>dialogs.close());
$('last-result-open').addEventListener('click',openLastResult);
$('last-result-close').addEventListener('click',()=>closeLastResult());
$('last-result-overlay').addEventListener('click',ev=>{if(ev.target===$('last-result-overlay'))closeLastResult();});
$('last-result-replay').addEventListener('click',()=>{const handNo=lastResultShown?.handNo;closeLastResult();if(handNo!=null&&ui.handReplays[handNo])openReplay(handNo);});
$('log-new').addEventListener('click',()=>{$('log-list').scrollTop=$('log-list').scrollHeight;$('log-list')._unread=0;$('log-new').hidden=true;});

// ←/→/Home/End step through the replay; Space plays or pauses unless a
// control that Space already activates has focus.
document.addEventListener('keydown', (ev) => {
  const overlay = $('replay-overlay');
  if (!replayController || !overlay || overlay.hidden || ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey) return;
  if (!(overlay.contains(ev.target) || ev.target === document.body) || ev.target.closest?.('select,input,textarea')) return;
  // Holding a key must not flip playback (or step) once per repeat — including
  // with focus on the page itself, the usual way Space toggles playback.
  if (ev.repeat && [' ', 'Enter'].includes(ev.key)) { ev.preventDefault(); return; }
  const at = replayController.state().step;
  if (ev.key === 'ArrowLeft') replayController.setStep(at - 1);
  else if (ev.key === 'ArrowRight') replayController.setStep(at + 1);
  else if (ev.key === 'Home') replayController.setStep(0);
  else if (ev.key === 'End') replayController.setStep(replayController.limit());
  else if (ev.key === ' ' && !ev.target.closest('button,summary,a')) replayController.togglePlay();
  else return;
  ev.preventDefault();
});
// ⓘ beside the notices that the help drawer explains.
$('learning-scope')?.after(helpButton('learning', '학습 수치의 의미'));
$('replay-disclaimer')?.after(helpButton('privacy', '복기 공개 범위'));
// Esc ends the first-turn guide when no dialog is open.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || ev.defaultPrevented || !onboarding.active || onboarding.suspended || dialogs.active || document.querySelector('dialog[open]')) return;
  onboarding.skip();
});
// Display settings changed here or in another document of this origin.
const followUnit = (value) => {
  changeUnit(value);
  if ($('display-unit')) $('display-unit').value = displayUnit;
  paint();
};
window.addEventListener('holdem:display-unit', (ev) => followUnit(ev.detail));
window.addEventListener('holdem:onboarding-reset', () => onboarding.reset());
window.addEventListener('storage', (ev) => {
  if (ev.key === 'holdem.display-unit.v1') followUnit(readPreference());
  if (ev.key === DISPLAY_KEYS.onboarding && ev.newValue === null) onboarding.reset();
  if (ev.key === DISPLAY_KEYS.hud || ev.key === DISPLAY_KEYS.aid) window.dispatchEvent(new CustomEvent('holdem:display-learning'));
});
$('replay-close')?.addEventListener('click', () => {
  closeReplay();
});
$('replay-overlay')?.addEventListener('click', (ev) => {
  if (ev.target === $('replay-overlay')) closeReplay();
});
$('final-log').addEventListener('click',()=>{ $('review-overlay').dataset.dismissed='true';dialogs.close();openPanel('log');});
$('review-close').addEventListener('click', () => {
  const overlay = $('review-overlay');
  overlay.dataset.dismissed = 'true';
  dialogs.close();
  $('review-reopen').focus();
});
$('review-reopen').addEventListener('click', () => {
  if(dialogs.active)dialogs.dismiss();
  $('review-overlay').dataset.dismissed = 'false';
  paintReview(ui.view);
  $('review-close').focus();
});
// The memo stays folded until asked for, then stays open for later decisions.
$('final-quiz-start').addEventListener('click', () => { void openFinalQuiz(); });
$('intent-note-toggle').addEventListener('click', () => {
  $('intent-note').closest('.intent-note-wrap').classList.add('is-open');
  $('intent-note-toggle').setAttribute('aria-expanded', 'true');
  $('intent-note').focus();
});

// The phone raise sheet (table-mobile.css): the action bar itself, lifted over the
// table from just under the board and pot (measured, so it never covers them) to
// the bottom. It and the records sheet are never open together.
let actionEditable = false;
let sheetStatusText = '';
function paintSheetStatus() {
  const mirror = $('sheet-status');
  mirror.textContent = sheetStatusText;
  mirror.hidden = !(sheetStatusText && compactLayout() && $('action-bar').classList.contains('options-expanded'));
}
function setOptionsExpanded(expanded) {
  const bar = $('action-bar');
  const next = Boolean(expanded) && (actionEditable || !compactLayout());
  if (bar.classList.contains('options-expanded') !== next) {
    bar.classList.toggle('options-expanded', next);
    $('action-options-toggle').setAttribute('aria-expanded', String(next));
  }
  if (next) setSideOpen(false, { focus: false });
  placeSheet();
  paintSheetStatus();
}
function placeSheet() {
  const bar = $('action-bar');
  // Only a lifted sheet (a phone held upright) is placed; sideways it stays in the rail.
  if (!bar.classList.contains('options-expanded') || !compactLayout() || getComputedStyle(bar).position !== 'absolute') { bar.style.removeProperty('--sheet-top'); bar.classList.remove('is-cramped'); return; }
  const stage = document.querySelector('.stage').getBoundingClientRect();
  const bottoms = [...document.querySelectorAll('#board .card, #pots')].filter((node) => node.getClientRects().length)
    .map((node) => node.getBoundingClientRect().bottom);
  if (!bottoms.length || !stage.height) return;
  // Never over the board or pot. When that leaves too little room (a short phone,
  // a keyboard) the sheet scrolls as a whole and its buttons stick to its bottom.
  const top = Math.max(...bottoms) - stage.top + 8;
  bar.style.setProperty('--sheet-top', `${Math.round(top)}px`);
  bar.classList.toggle('is-cramped', stage.height - top < 320);
}
// Entering the phone layout (or resizing) with the sheet open re-applies its rules:
// a locked turn folds it, the status mirror follows, and the sheet is re-placed.
function settleSheet() {
  if (compactLayout() && !actionEditable) setOptionsExpanded(false);
  placeSheet();
  paintSheetStatus();
}
globalThis.addEventListener?.('resize', settleSheet);
$('action-options-toggle').addEventListener('click', () => {
  const expanded = !$('action-bar').classList.contains('options-expanded');
  setOptionsExpanded(expanded);
  // Phones: the sheet opens without focusing the field, so no keyboard covers it.
  if(expanded && !compactLayout())$('raise-amount').focus({preventScroll:true});
});
// The phone stepper: half a big blind in big-blind mode, one big blind in chips.
for (const [id, direction] of [['raise-dec', -1], ['raise-inc', 1]]) $(id).addEventListener('click', () => {
  const legal = ui.view?.legal;
  if (!legal || pendingAction || !legal.canRaise || legal.minRaiseTo > legal.maxRaiseTo) return;
  const bb = ui.view.blinds?.[1];
  setRaiseTo(amountEditor.state.unit === 'bb' ? stepRaiseTo(raiseTo, legal, bb, direction) : clampRaiseTo(raiseTo + direction * (bb > 0 ? bb : 1), legal));
  markAmountValid(true);
});
$('action-reconcile').addEventListener('click', () => void actionController?.reconcile());
$('action-retry').addEventListener('click', () => void actionController?.retry());

const token = appGameId ? authToken() : new URLSearchParams(location.search).get('token');
let revision = 0;
const buffer = [];
let booted = false;
let openingAttempt = 0;
async function getSnapshot({ signal } = {}) {
  const generation=hintState.capture();
  const requestedAt=Date.now();
  const response = await (appGameId ? appFetch('snapshot',{signal}) : fetch(`/api/snapshot?${new URLSearchParams({ token })}`, { signal }));
  if (!response.ok) {
    const body=await response.json().catch(()=>({}));
    throw Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:body.code??(response.status>=500?'RELAY_UNAVAILABLE':'NETWORK_ERROR')});
  }
  serverOffsetMs = serverClockOffset(response.headers.get('Date'),Date.now(),requestedAt);
  const snapshot=await response.json();let canRestore=false;
  try{if(appGameId&&new URLSearchParams(location.search).get('terminal')==='1')return snapshot;const status=await getStatus({signal});canRestore=status.decisionId===snapshot.view?.legal?.decisionId&&['rejected','unreceived'].includes(status.phase);}catch{}
  hintRequests.set(snapshot,{generation,canRestore});return snapshot;
}
async function getStatus({ signal } = {}) {
  const response = await (appGameId ? appFetch('action-status',{signal}) : fetch(`/api/action-status?${new URLSearchParams({ token })}`, { signal }));
  if (!response.ok) {
    const body=await response.json().catch(()=>({}));
    throw Object.assign(new Error('AUTHORITY_UNAVAILABLE'),{code:body.code??(response.status>=500?'RELAY_UNAVAILABLE':'NETWORK_ERROR')});
  }
  return response.json();
}
async function legacyGameEpoch(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function initializeController() {
  const { uuid } = await import('./uuid.js');
  const gameEpoch = appGameId ? appEpoch : await legacyGameEpoch(token);
  const controller = actionController = createActionController({
    gameEpoch, getSnapshot, getStatus, storage: sessionStorage, uuid,
    postAction: async (body, { signal }) => {
      const participant = new URLSearchParams(location.search).get('participant') === '1';
      const live = $('intent-note')?.value;
      const note = participant ? undefined
        : typeof body.note === 'string' ? body.note
          : typeof live === 'string' ? live
            : undefined;
      const payload = appGameId ? {...body} : { token, ...body };
      if (!participant && typeof note === 'string') payload.note = note;
      else delete payload.note;
      const actionOptions={method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)};
      const response=await (appGameId ? appFetch('action',actionOptions) : fetch('/api/action',actionOptions));
      const result = await response.json();
      return response.ok ? result : { ...result, ok: false };
    },
    // #403: a snapshot older than the last frame applied is not painted, and returns false so the
    // controller does not take it for a paint (a paint returns nothing, as the controller's default).
    onSnapshot: (snapshot) => {
      if (snapshot.revision < revision) return false;
      renderSnapshot(snapshot); revision = snapshot.revision;
    },
    onState: (state) => {
      // #403: a controller renderSnapshot detached (the seat became a spectator's) paints nothing.
      if (actionController !== controller) return;
      if(ui.sessionEnded){paintEndedControls();return;}
      pendingAction = state.disabled;
      $('action-status').textContent = state.phase === 'idle' && state.decisionId ? turnPrompt(ui.view) ?? state.message : state.message;
      const notice=$('action-notice');if(notice){notice.textContent=formatActionNotice(state.notice);notice.hidden=!notice.textContent;}
      $('action-retry').hidden = !state.canRetry;
      $('action-retry').disabled = !state.canRetry;
      $('action-reconcile').hidden = !['unknown', 'unreceived', 'accepted', 'delivered', 'consumed', 'paused'].includes(state.phase);
      // A plain "your turn" line: the phone dock lets its buttons say it (table-mobile.css);
      // sending, recovery and notices always show.
      const routine = state.phase === 'idle' && Boolean(state.decisionId) && !state.disabled && !$('action-notice')?.textContent && $('action-retry').hidden && $('action-reconcile').hidden;
      $('action-status').closest('.action-feedback').classList.toggle('is-routine', routine);
      // While a request is in flight or unresolved (the recovery buttons live in the
      // dock's first line) the lifted raise sheet folds and stays shut. Once input is
      // open again (idle, or a rejection to correct) it may open; it then repeats the
      // status and notice at its top, since it covers the dock.
      actionEditable = !state.disabled && Boolean(state.decisionId);
      $('action-options-toggle').disabled = !actionEditable;
      if (!actionEditable && compactLayout()) setOptionsExpanded(false);
      sheetStatusText = [routine ? '' : $('action-status').textContent, $('action-notice')?.textContent ?? ''].filter(Boolean).join(' · ');
      paintSheetStatus();
      paintActionBar(ui.view);
    },
  });
}
function applyMessage(m) {
  if (m.snapshot && m.revision >= revision) {
    renderSnapshot(m.snapshot); revision = m.revision;
    actionController?.observe(m.snapshot.view, {revision:m.revision});
    if (m.snapshot.view) {booted = true; setConn(true);}
    return;
  }
  if (m.revision <= revision) return;
  const contiguous = m.revision === revision + 1;
  revision = m.revision; render(m, contiguous);
}
// The record of an ended game. This document shows one game, the one its address names, and whoever
// leaves that game takes the document away (lobby.js, join.js), so a late answer paints nothing else.
async function openRecord() {
  $('action-status').textContent='기록을 불러오는 중…';
  try {
    const snapshot=await recoverFinalSnapshot({getSnapshot,record:true});
    if(!snapshot)throw new Error('AUTHORITY_UNAVAILABLE');
    ui.sessionEnded=true;renderSnapshot(snapshot);paintEndedControls();setConn(false,'게임 종료');$('action-status').textContent='종료된 게임 기록입니다.';
  } catch {showBootError('기록을 불러오지 못했습니다.');}
}
if (!token) showBootError('접속 토큰이 없습니다. 게임에서 제공한 접속 링크를 다시 열어 주세요.');
else if (appGameId && new URLSearchParams(location.search).get('terminal') === '1') {
  await openRecord();
}
else {
  const es = appGameId ? eventStream('events?after=0', { request: appFetch }) : new EventSource(`/api/events?${new URLSearchParams({ token, after: '0' })}`);
  es.addEventListener('hint-clear',event=>{
    try{const payload=JSON.parse(event.data);if(payload.decisionId===ui.view?.legal?.decisionId){hideHint(payload.decisionId);void actionController?.reconcile();}}catch{hideHint();}
  });
  es.onmessage = (event) => {
    try {
      const msg = { revision: Number(event.lastEventId), ...JSON.parse(event.data),hintGeneration:hintState.capture() };
      if (msg.snapshot) {applyMessage(msg); return;}
      if (!booted) { buffer.push(msg); return; }
      applyMessage(msg);
    } catch (error) {
      console.error('UI_RENDER_FAILED', error?.name, String(error?.stack??'').split('\n').slice(1).join('\n'));
      setConn(false); actionController?.disconnect();
    }
  };
  es.onopen = async ({signal} = {}) => {
    const attempt=++openingAttempt;
    const current=()=>!signal?.aborted && attempt===openingAttempt && !ui.sessionEnded;
    try {
      const snapshot = await getSnapshot({signal});
      if(!current())return;
      if (isSpectating(snapshot.view)) {if(snapshot.revision >= revision){renderSnapshot(snapshot);revision = snapshot.revision;}}
      else {
        if (!actionController) await initializeController();
        if(!current())return;
        await actionController.connect(snapshot);
      }
      if(!current())return;
      booted = true; setConn(true);
      for (const msg of buffer.splice(0)) applyMessage(msg);
    } catch (error) {
      if(!current())return;
      booted = false; setConn(false); actionController?.disconnect();
      $('action-status').textContent = '현재 상태를 불러오지 못했습니다. 연결 또는 접속 링크를 확인하세요.';
      if(appGameId)throw error;
    }
  };
  es.onerror = () => { booted = false; setConn(false); actionController?.disconnect(); };
  if(appGameId) {
    es.onretry=attempt=>{shellRetries=attempt;setConn(false,`재접속 중… (${attempt}번째)`);};
    es.onfatal=async(code,{signal})=>{
      ++openingAttempt;booted=false;clearInterval(poll);actionController?.disconnect();
      if(code==='SESSION_INACTIVE') {
        ui.sessionEnded=true;paintEndedControls();setConn(false,'종료 결과를 확인하고 있습니다…');
        try {
          const snapshot=await recoverFinalSnapshot({getSnapshot,signal});
          if(signal.aborted)return;
          if(snapshot && snapshot.revision>=revision){renderSnapshot(snapshot);revision=snapshot.revision;}
        } catch { /* Rendering failure must not undo authoritative termination. */ }
        finally {
          if(!signal.aborted){
            ui.sessionEnded=true;
            try {paint();} finally {paintEndedControls();setConn(false,'게임 종료');}
          }
        }
      } else setConn(false,'게임 연결이 종료되었습니다');
    };
  }

  const poll = setInterval(() => {
    if (booted && actionController && ['unknown', 'unreceived', 'accepted', 'delivered', 'consumed', 'paused'].includes(actionController.state.phase)) void actionController.reconcile();
  }, 2500);
  window.addEventListener('pagehide', () => { clearInterval(poll); es.close(); });
}
paint();
