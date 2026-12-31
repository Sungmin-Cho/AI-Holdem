import {paintFinalPanel} from './final-panel.js';
import {rankLabel,shareText} from './final-summary.js';
import {formatAmount,formatSignedAmount} from './chip-format.js';
import {createShellBridge} from './shell-bridge.js';
import {paintShellContext} from './shell-context.js';
import {helpButton,wireHelpMenu} from './help-panel.js';
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
if (params.get('code')) $('join-code').value = params.get('code');
if (location.hash.startsWith('#rejoin=')) {
  sessionStorage.setItem('holdem-participant-token', location.hash.slice(8));
  history.replaceState(null, '', location.pathname);
}
let fails = 0;
let latest = null;
let tableIdentity = null;
let polling = false;
let summaryIdentity=null,finalSummary=null,finalPanelKey=null;
async function loadSummary(state,token) {
  const id=state.game.gameId,epoch=state.game.gameEpoch,key=`${id}:${epoch}`;
  if(summaryIdentity===key)return;
  summaryIdentity=key;finalSummary=null;
  for(let attempt=0;attempt<4;attempt++) {
    if(attempt)await new Promise(resolve=>setTimeout(resolve,2500));
    if(summaryIdentity!==key)return;
    try {
      const response=await fetch(`/api/p/game/${id}/summary`,{headers:{authorization:`Bearer ${token}`,'x-game-epoch':epoch},signal:AbortSignal.timeout(8000)});
      if(!response.ok)throw new Error('SUMMARY_UNAVAILABLE');
      const summary=await response.json();
      if(summaryIdentity===key){finalSummary=summary;paintFinal(latest.game.final,latest);}
      return;
    } catch { /* bounded retries, final stacks remain available */ }
  }
}
const JOIN_ERRORS = {
  BAD_CODE: '참가 코드가 올바르지 않습니다.',
  ROOM_FULL: '참가 인원이 가득 찼습니다.',
  ROOM_LOCKED: '게임 준비 또는 진행 중입니다. 게임 종료 후 다시 시도하세요.',
  SPECTATOR_FULL: '관전 정원(20명)이 가득 찼습니다.',
  STALE_ROOM: '방 상태가 바뀌었습니다. 다시 시도하세요.',
  NAME_TAKEN: '이미 쓰인 이름입니다. 다른 이름을 선택하세요.',
  JOIN_LOCKED: '이 주소는 잠시 참가가 잠겼습니다.',
  ROOM_NOT_FOUND: '세션을 찾을 수 없습니다.',
  RATE_LIMIT: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.',
};
function paintFinal(final,state) {
  if(!final?.stacks)return;
  const spectator=state.me.roomRole==='spectator'||state.me.viewerRole==='spectator';
  const key=JSON.stringify([final,finalSummary,state.me.playerId,spectator]);if(key===finalPanelKey)return;finalPanelKey=key;
  const table=$('final-stacks');table.replaceChildren();
  // Same amounts as the host's result panel: cash in the fixed big blind, a
  // tournament (or an older host without these fields) in chips.
  const cash=final.mode==='cash-training'&&Number.isSafeInteger(final.bigBlind);
  const bb=cash?final.bigBlind:null,plain=value=>formatAmount(value,bb,'bb').primary,signed=value=>formatSignedAmount(value,bb,'bb').primary;
  const hasNet=final.stacks.every(row=>Number.isSafeInteger(row.net));
  // A tournament that recorded its places sends them in order, a player still in play (no place
  // yet) first, and what each place pays.
  const hasPrize=final.stacks.some(row=>Object.hasOwn(row,'prize'));
  const head=document.createElement('tr');
  for(const label of ['순위','이름',...(hasNet?['증감']:[]),...(cash?[]:['최종 스택']),...(hasPrize?['상금']:[])]){const th=document.createElement('th');th.textContent=label;head.append(th);}
  const thead=document.createElement('thead');thead.append(head);table.append(thead);
  for(const row of [...final.stacks].sort((a,b)=>(a.rank??0)-(b.rank??0))) {
    const tr=document.createElement('tr');if(row.playerId===state.me.playerId)tr.className='is-viewer';
    for(const value of [rankLabel(row),row.name??row.playerId,...(hasNet?[signed(row.net)]:[]),...(cash?[]:[Number.isSafeInteger(row.stack)?plain(row.stack):'']),...(hasPrize?[Number.isFinite(row.prize)?shareText(row.prize):'—']:[])]){const td=document.createElement('td');td.textContent=String(value);tr.append(td);}table.append(tr);
  }
  paintFinalPanel($('final-details'),{summary:finalSummary,viewer:spectator?null:state.me.playerId,
    view:{seats:[],mode:cash?'cash-training':'tournament',blinds:cash?[null,final.bigBlind]:undefined},includeRanking:false});

}
// The table in the iframe hides its own top bar once this page answers the
// handshake; the header then shows its hand, blinds, net and connection. The
// iframe element is replaced for each game, so the bridge is rebound with it.
let tableGame = null;
let bridge = null;
// The table cannot see a pause; this page polls it, so the level clock reads paused here.
function paintContext(context) {
  paintShellContext($('shell-context'), context, { paused: ['pausing', 'paused'].includes(latest?.game?.state) });
}
function bindBridge() {
  bridge?.dispose();
  paintShellContext($('shell-context'), null);
  bridge = createShellBridge({ frame: $('table'), identity: () => tableGame, onContext: paintContext });
}
function paintProvider(state) {
  // Before joining the page cannot know the host's choice, so the form carries
  // the general notice; once joined, a JEV game gets this banner.
  const jev = state.game?.aiProvider === 'jev';
  $('ai-provider').hidden = !jev;
  $('ai-provider').textContent = jev ? '상대 AI: JEV · 게임 중 AI 결정마다 그 AI의 자기 패와 공개 플레이 정보가 TypeSafe AI로 전송됩니다. 참가자의 패와 이름은 보내지 않습니다.' : '';
}
function paintWaiting(state) {
  const room = state.room ?? {};
  const people = Array.isArray(room.participants) ? room.participants : [];
  const seated = people.filter((row) => row.roomRole === 'seated').length;
  const ai = Number.isSafeInteger(room.totalSeats) ? Math.max(0, room.totalSeats - 1 - seated) : null;
  $('waiting-summary').textContent = `${room.hostName ?? '호스트'} 님의 테이블${Number.isSafeInteger(room.totalSeats) ? ` · ${room.totalSeats}인` : ''}${ai !== null ? ` · 나머지 ${ai}석은 AI` : ''}`;
  const rows = [{ name: room.hostName ?? '호스트', role: '호스트', connected: true, me: false }, ...people.map((row) => ({
    name: row.name, role: row.roomRole === 'spectator' ? '관전' : '플레이어', connected: row.connected === true, me: row.me === true,
  }))];
  const list = $('waiting-participants');
  list.replaceChildren(...rows.map((row) => {
    const item = document.createElement('li');
    item.className = `waiting-row${row.connected ? '' : ' is-away'}`;
    const dot = document.createElement('span'); dot.className = 'waiting-dot'; dot.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span'); name.className = 'waiting-name'; name.textContent = row.me ? `${row.name} (나)` : row.name;
    const role = document.createElement('span'); role.className = 'ui-pill'; role.textContent = row.role;
    const status = document.createElement('span'); status.className = 'waiting-state'; status.textContent = row.connected ? '접속 중' : '연결 끊김';
    item.append(dot, name, role, status);
    return item;
  }));
}
async function poll() {
  const token = sessionStorage.getItem('holdem-participant-token');
  if (!token || polling) return;
  polling = true;
  try {
    const res = await fetch('/api/p/state', { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error('offline');
    fails = 0;
    if($('join-error').dataset.kind==='offline'){$('join-error').textContent='';delete $('join-error').dataset.kind;}
    const state = await res.json();
    latest = state;
    paintProvider(state);
    $('member-controls').hidden = false;
    const spectator = state.me.roomRole === 'spectator';
    const watching = spectator || state.me.viewerRole === 'spectator';
    // The host chose what spectators see when the room opened (issue 430); an absent value is all cards.
    const publicOnly = state.room.spectatorCards === 'public';
    $('member-role').textContent = `${watching ? (publicOnly ? '관전 중 · 공개된 카드만' : '관전 중 · 모든 카드 공개') : '플레이어'} · 관전자 ${state.room.spectatorCount ?? 0}명`;
    $('waiting-spectator-cards').textContent = `관전자에게 보이는 카드: ${publicOnly ? '공개된 카드만' : '모든 카드'}`;
    $('seat-request').hidden = !spectator;
    $('seat-request').disabled = !state.room.canRequestSeat;
    $('seat-request').title = state.room.status !== 'open' ? '게임 종료 후 신청 가능' : state.room.canRequestSeat ? '' : '참가 인원이 가득 찼습니다';
    $('leave').hidden = !watching && state.room.status === 'locked';
    $('leave').textContent = watching ? '관전 나가기' : '나가기';
    $('join-form').hidden = true;
    $('join-panel').hidden = true;
    const admitted = watching || Boolean(state.me.playerId);
    const final = admitted ? state.game?.final : null;
    const inGame = admitted && ['playing','pausing','paused','stopping','finalizing','completed','ended'].includes(state.game?.state);
    $('waiting').hidden = inGame || Boolean(final);
    $('playing').hidden = !inGame;
    document.body.classList.toggle('has-game', !$('playing').hidden);
    $('pause-banner').hidden = state.game?.state !== 'paused';
    repaintContext();
    $('final').hidden = !final;
    if (final) {
      // First: it drops the summary of a game this page showed before.
      void loadSummary(state,token);
      paintFinal(final,state);
      $('final-reason').textContent = state.game.final.result === 'lose' ? '모든 인간 플레이어 탈락으로 종료되었습니다.'
        : state.game.final.result === 'abort' ? '게임이 중단되었습니다.' : '게임이 완료되었습니다.';
    }
    $('waiting-status').textContent = state.game?.state === 'starting'
      ? '게임 준비 중'
      : '호스트가 시작하기를 기다리는 중';
    if (!$('waiting').hidden) paintWaiting(state);
    const identityOf = (gameEpoch) => inGame && state.game?.gameId && gameEpoch
      ? `${state.game.gameId}:${gameEpoch}:${state.me.viewerGeneration}` : null;
    // #499: a poll without an epoch could not read it just now, which says nothing against the live table that
    // is shown (the lobby's rule, #486): its stream asks again by itself. Another game, viewer or seat still takes
    // it away. The screen of a game that is over stops asking after a few failures, so it is opened again instead.
    const kept = !state.game?.gameEpoch && !['completed','ended'].includes(state.game?.state) && tableIdentity !== null && identityOf(tableGame?.gameEpoch) === tableIdentity;
    const identity = kept ? tableIdentity : identityOf(state.game?.gameEpoch);
    if (identity !== tableIdentity) {
      // Remove the old document and its SSE/card/receipt state before any new game.
      const table = document.createElement('iframe');table.id='table';table.title='홀덤 테이블';
      $('table').replaceWith(table);tableIdentity=identity;
      tableGame = identity ? { gameId: state.game.gameId, gameEpoch: state.game.gameEpoch } : null;
      bindBridge();
      if(summaryIdentity && !summaryIdentity.startsWith(`${state.game?.gameId}:`)){summaryIdentity=null;finalSummary=null;finalPanelKey=null;}
    }
    if (identity && !$('table').getAttribute('src')) {
      $('table').src = `/table?participant=1&appGame=${state.game.gameId}&epoch=${encodeURIComponent(state.game.gameEpoch)}${['completed','ended'].includes(state.game.state)?'&terminal=1':''}`;
    }
  } catch {
    fails += 1;
    if (fails >= 5){$('join-error').dataset.kind='offline';$('join-error').textContent = '세션이 닫혔거나 호스트가 오프라인입니다';}
  } finally {polling=false;}
}
$('join-form').onsubmit = async (event) => {
  event.preventDefault();
  $('join-error').textContent = '';
  const res = await fetch('/api/join', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: $('join-code').value, name: $('join-name').value }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    delete $('join-error').dataset.kind;
    $('join-error').textContent = JOIN_ERRORS[body.code] ?? body.code ?? '참가에 실패했습니다';
    return;
  }
  sessionStorage.setItem('holdem-participant-token', body.participantToken);
  history.replaceState(null, '', location.pathname);
  await poll();
};
$('leave')?.addEventListener('click', async () => {
  const token = sessionStorage.getItem('holdem-participant-token');
  const response = await fetch('/api/p/leave', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) { delete $('join-error').dataset.kind; $('join-error').textContent='지금은 나갈 수 없습니다. 잠시 후 다시 시도하세요.';return; }
  sessionStorage.removeItem('holdem-participant-token');
  location.reload();
});
$('seat-request')?.addEventListener('click', async () => {
  if (!latest) return;
  const response = await fetch('/api/p/seat-request', {method:'POST',headers:{
    authorization:`Bearer ${sessionStorage.getItem('holdem-participant-token')}`,'content-type':'application/json'},
    body:JSON.stringify({expectedRoomId:latest.room.roomId,expectedRevision:latest.room.revision})});
  const result = await response.json().catch(()=>({}));
  delete $('join-error').dataset.kind;
  $('join-error').textContent=response.ok ? '' : JOIN_ERRORS[result.code] ?? '참가 신청에 실패했습니다.';
  await poll();
});
wireHelpMenu();
$('join-transfer-help').append(helpButton('privacy', '외부 전송'));
// Follow the BB/chips choice made here or in the table's own selector.
const repaintContext = () => paintContext(bridge?.context ?? null);
window.addEventListener('storage', (event) => { if (event.key === 'holdem.display-unit.v1') repaintContext(); });
window.addEventListener('holdem:display-unit', repaintContext);
bindBridge();
setInterval(poll, 1000);
poll();
