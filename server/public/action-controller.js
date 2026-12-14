const WAITING = new Set(['sending', 'reconciling', 'accepted', 'delivered', 'consumed', 'unknown', 'unreceived', 'paused']);
const PHASES = new Set(['accepted', 'delivered', 'consumed', 'rejected']);
const MESSAGES = {
  idle: '내 차례입니다. 액션을 선택하세요.',
  sending: '액션을 보내는 중…',
  reconciling: '접수 상태와 현재 차례를 확인하는 중…',
  accepted: '액션이 접수됐습니다. 게임 진행을 기다리는 중…',
  delivered: '접수된 액션을 처리하는 중입니다. 다시 누르지 않아도 됩니다.',
  consumed: '액션이 반영됐습니다. 다음 차례를 기다리는 중…',
  rejected: '액션이 거부됐습니다. 현재 가능한 액션을 다시 고르세요.',
  unreceived: '전송 결과를 확인하지 못했습니다. 같은 액션을 다시 보내거나 상태를 확인하세요.',
  unknown: '접수 여부를 확인하지 못했습니다. 연결이 돌아오면 상태 확인을 눌러 주세요.',
  paused: '일시정지 중이에요. 재개되면 다시 고를 수 있어요.',
  storage: '복구 정보를 저장할 수 없습니다. 브라우저 저장 공간을 확인한 뒤 새로고침하세요.',
};

/** Network/auth adapters are injected. Only a hash of the authenticated game token
 * identifies the game. Credentials never enter the persisted request object. */
export function createActionController({ gameEpoch, postAction, getSnapshot, getStatus, storage,
  onState = () => {}, onSnapshot = () => {}, uuid = () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }, timeoutMs = 8000 } = {}) {
  let view = null;
  let request = null;
  let phase = 'unknown';
  let errorCode = null;
  let notice = null;
  let revision = 0;
  let inflight = null;
  let inflightTicket = 0;
  let viewRevision = 0;
  let requestGeneration = 0;
  let knownReceipt = null;
  let sendingCount = 0;
  let storageLoaded = false;
  let closedDecisionId = null;
  // The decision the table shows (undefined before the first paint). app.js paints the view a read
  // applies (onSnapshot, which returns false when app.js skips the paint of a snapshot older than the
  // last frame it applied) and every stream view it renders, then calls observe() with it whatever its
  // revision; it never paints onopen's snapshot (connect()). Its dock sends the controller's decision,
  // so input and the retry stay shut while the two differ, and a notice, set on the decision shown,
  // goes when the table shows another. A notice set before the first paint (an answer to a reload's
  // retry) is about the decision it was sent on (noticeOn), and stays if the first paint shows that one.
  let shown;
  let noticeOn;
  const showing = (decisionId) => {
    if (decisionId === shown) return false;
    if (!(shown === undefined && decisionId === noticeOn)) notice = null;
    shown = decisionId; return true;
  };
  const unpainted = () => shown !== undefined && shown !== currentId();
  const receiptRank = { accepted: 1, delivered: 2, consumed: 3 };
  const key = typeof gameEpoch === 'string' && gameEpoch ? `holdem.action.v1.${gameEpoch}` : null;
  const currentId = () => view?.legal?.decisionId ?? null;
  const state = () => Object.freeze({ phase, requestId: request?.requestId ?? null,
    // #403: a read whose paint app.js skipped (UNPAINTED) applied nothing of its status; the retry waits
    // for a read that paints, also once a stream frame paints that decision (!unpainted()).
    decisionId: currentId(), canRetry: Boolean(request && request.decisionId === currentId() && !view?.gameOver && !sendingCount && !knownReceipt && ['unreceived', 'unknown'].includes(phase) && !unpainted() && errorCode !== 'UNPAINTED'), disabled: !currentId() || Boolean(view?.gameOver) || WAITING.has(phase) || unpainted(),
    notice: notice ? Object.freeze({...notice}) : null,
    message: phase === 'idle' && !currentId() ? (view?.gameOver ? '게임이 끝났습니다. 학습실에서 복습을 이어갈 수 있습니다.' : '다른 플레이어의 차례를 기다리고 있습니다.') : (MESSAGES[errorCode === 'STORAGE' ? 'storage' : phase] ?? MESSAGES.unknown), errorCode });
  const emit = () => { const next = state(); onState(next); return next; };
  const setPhase = (next, code = null) => { phase = next; errorCode = code; return emit(); };
  function load() {
    storageLoaded = false;
    if (!key) throw new Error('GAME_IDENTITY_UNAVAILABLE');
    const raw = storage.getItem(key);
    if (!raw) { storageLoaded = true; return; }
    const stored = JSON.parse(raw);
    if (typeof stored.decisionId !== 'string' || typeof stored.requestId !== 'string'
      || !['fold', 'check', 'call', 'raise'].includes(stored.action)
      || (stored.action === 'raise' && !Number.isSafeInteger(stored.amount))) throw new Error('STORAGE');
    if (stored.decisionId === currentId()) capture(stored);
    storageLoaded = true;
  }
  function capture(value) {
    const next = Object.freeze({
      decisionId: value.decisionId, requestId: value.requestId, action: value.action,
      ...(value.action === 'raise' ? { amount: value.amount } : {}),
      ...(typeof value.note === 'string' ? { note: value.note } : {}),
    });
    if (JSON.stringify(next) === JSON.stringify(request)) return;
    requestGeneration += 1; knownReceipt = null; request = next;
  }
  function release() {
    request = null; requestGeneration += 1; knownReceipt = null;
    // A storage failure must not strand the state machine mid-transition; a stale
    // stored request is re-validated against the server on the next load anyway.
    try { storage.removeItem?.(key); } catch { /* next load reconciles */ }
  }
  function rememberReceipt(receipt) {
    if (knownReceipt?.decisionId === receipt.decisionId && knownReceipt.requestId === receipt.requestId
      && receiptRank[knownReceipt.phase] > receiptRank[receipt.phase]) return;
    knownReceipt = { decisionId: receipt.decisionId, requestId: receipt.requestId, phase: receipt.phase };
  }
  function persist(next) {
    try { storage.setItem(key, JSON.stringify(next)); capture(next); return true; }
    catch { notice={code:'STORAGE'};setPhase('unknown', 'STORAGE'); return false; }
  }
  async function bounded(fn) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn({ signal: controller.signal })),
        new Promise((_, reject) => { timer = setTimeout(() => {
          controller.abort(); reject(new Error('TIMEOUT'));
        }, timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  async function reconcile() {
    // Join a read only while its answer can still be applied. One that a disconnect (or a
    // cancellation proof) made stale ends with no change, so joining it would leave the caller
    // as it was: connect() learning nothing, a failed send resting in 'sending'.
    if (inflight && inflightTicket === revision) return inflight;
    const ticket = ++revision;
    setPhase('reconciling');
    const read = (async () => {
      try {
        const snapshot = await bounded(getSnapshot);
        const receipt = await bounded(getStatus);
        if (ticket !== revision) return state();
        if (!key || !snapshot || snapshot.ok === false || !('view' in snapshot)
          || receipt?.ok !== true) throw new Error('AUTHORITY_UNAVAILABLE');
        if (Number.isInteger(snapshot.revision) && snapshot.revision < viewRevision) throw new Error('STALE_SNAPSHOT');
        const decisionId = snapshot.view?.legal?.decisionId ?? null;
        if (receipt.decisionId !== decisionId) throw new Error('STALE_STATUS');
        view = snapshot.view;
        if (Number.isInteger(snapshot.revision)) viewRevision = snapshot.revision;
        // An unreceived server read cannot replace an unread local intent.
        // Retry initialization against this authoritative decision before unlock.
        if (!storageLoaded) load();
        // #403: a paint app.js skipped is no paint. On a decision other than the one the table shows
        // (unpainted(): the view is already the snapshot's), input and the retry stay shut in a phase the
        // poll reads again, until a read paints it. Before the first paint the read applies as any read.
        if (onSnapshot(snapshot) === false && unpainted()) throw new Error('UNPAINTED');
        showing(decisionId);
        if ((request && request.decisionId !== decisionId) || (knownReceipt && knownReceipt.decisionId !== decisionId)) release();
        // #235: the server's durable cancellation of this exact request is the one
        // fence that proves no earlier POST can still be accepted. Release it.
        if (request && Array.isArray(receipt.cancelled) && receipt.cancelled.includes(request.requestId)
          && receipt.requestId !== request.requestId) {
          release();
          notice = { code: 'ACTION_CANCELLED' };
        }
        // An earlier rejection of this exact request (superseded by another tab's
        // correction) is equally terminal; without it the mismatch below locks.
        if (request && Array.isArray(receipt.rejected) && receipt.rejected.includes(request.requestId)
          && receipt.requestId !== request.requestId) {
          release();
          notice = { code: 'ACTION_REJECTED' };
        }
        if ((receipt.phase === null || receipt.phase === 'unreceived') && receipt.requestId === null) {
          // A read is not a cancellation fence. It may race any previously
          // issued POST, including one whose fetch rejected or timed out.
          // While the game is paused a free tab stays locked instead of burning
          // cancellation slots on clicks the gate would refuse anyway.
          return setPhase(knownReceipt?.phase ?? (request ? 'unreceived' : (receipt.paused === true ? 'paused' : 'idle')));
        }
        if (!PHASES.has(receipt.phase) || typeof receipt.requestId !== 'string' || !receipt.requestId) {
          throw new Error('INVALID_STATUS');
        }
        // A receipt belonging to another tab also blocks this tab. A rejection
        // is authoritative for correction only when it is our request (or none).
        if (receipt.phase === 'rejected') {
          if (request && receipt.requestId !== request.requestId) throw new Error('RECEIPT_MISMATCH');
          release();
          const cancelledNow = notice?.code === 'ACTION_CANCELLED';
          if (!cancelledNow) notice={code:['STALE_DECISION','ILLEGAL_ACTION','VERSION_MISMATCH'].includes(receipt.reason)?receipt.reason:'ACTION_REJECTED'};
          // #235: an older rejected receipt must not reopen input while paused.
          return setPhase(receipt.paused === true ? 'paused' : 'rejected');
        }
        rememberReceipt(receipt);
        return setPhase(knownReceipt.phase);
      } catch (error) {
        if (ticket === revision) return setPhase('unknown', error.message);
        return state();
      } finally { if (inflight === read) inflight = null; }
    })();
    inflight = read; inflightTicket = ticket;
    return read;
  }
  return {
    get state() { return state(); },
    async connect(snapshot) {
      const before = currentId();
      // onopen's snapshot can be older than a view a later read already applied: like observe()
      // and reconcile, never take the view back.
      if (!(Number.isInteger(snapshot?.revision) && snapshot.revision < viewRevision)) {
        view = snapshot?.view ?? null;
        if (Number.isInteger(snapshot?.revision)) viewRevision = snapshot.revision;
      }
      // Until a read applies it the table shows what it showed: on another decision, input shuts
      // now (unpainted()), and a joined read says so as a new one does.
      const changed = currentId() !== before;
      try { load(); } catch (error) {return setPhase('unknown', error.message); }
      const joining = Boolean(inflight) && inflightTicket === revision;
      const read = reconcile();
      if (joining && changed) setPhase('reconciling');
      return read;
    },
    observe(nextView, { revision: nextRevision } = {}) {
      // app.js painted nextView before observe(), also one older than the controller's view.
      const moved = showing(nextView?.legal?.decisionId ?? null);
      if (Number.isInteger(nextRevision)) {
        if (nextRevision < viewRevision) { if (moved) emit(); return; }
        viewRevision = nextRevision;
      }
      const before = currentId();
      view = nextView;
      if (currentId() !== closedDecisionId) closedDecisionId = null;
      // The notice is the shown decision's: showing() above clears it when the table shows another.
      if (currentId() !== before) { setPhase('unknown'); void reconcile(); }
      else emit();
    },
    disconnect() { ++revision; return setPhase('unknown'); },
    reconcile,
    send: sendAction,
    async retry() {
      if (!state().canRetry) return state();
      return sendAction(request.action, request.amount);
    },
  };

  async function sendAction(action, amount, note) {
    if (closedDecisionId && currentId() === closedDecisionId) return state();
    const unchanged = request?.decisionId === currentId() && request.action === action
      && request.amount === (action === 'raise' ? amount : undefined);
    if (!key || (request && !unchanged) || (state().disabled && !(unchanged && state().canRetry))) return state();
    if (!['fold', 'check', 'call', 'raise'].includes(action)
      || (action === 'raise' && !Number.isSafeInteger(amount))) return state();
    if (!request && !persist({
      decisionId: currentId(), requestId: uuid(), action,
      ...(action === 'raise' ? { amount } : {}),
      ...(typeof note === 'string' ? { note } : {}),
    })) return state();
    const captured = request;
    const generation = requestGeneration;
    const held = () => requestGeneration === generation && request === captured;
    const stillCurrent = () => held() && currentId() === captured.decisionId;
    // The answer is about the decision the POST was sent on. If the table has since painted another
    // (a stream view), the notice it shows is that decision's: the answer neither sets nor clears it.
    // (While the controller's decision is that one this is !unpainted(); #403: while it is none, a
    // viewless reconnect, the table still shows the decision the POST was sent on.)
    const tell = (next) => {
      if (shown === undefined || shown === captured.decisionId) { notice = next; noticeOn = captured.decisionId; }
    };
    sendingCount += 1;
    setPhase('sending');
    try {
      const result = await bounded(async (options) => {
        const response = await postAction(captured, options);
        // Observe a late settlement even after the timeout race has ended, but
        // never resurrect a request terminalized by rejection/advancement.
        // The acceptance of the request still held is kept even while the controller's view has left its
        // decision (a reconnect snapshot with no view for this seat): it must never be sent again. The
        // phase and the notice speak of the decision in view, so they wait for it.
        if (held() && response?.ok === true) {
          if (!knownReceipt || knownReceipt.requestId === captured.requestId) {
            rememberReceipt({ decisionId: captured.decisionId, requestId: captured.requestId, phase: 'accepted' });
          }
          if (stillCurrent()) { tell(null); setPhase(knownReceipt.phase); }
        }
        return response;
      });
      // #403: an answer that ends the request still held acts on it whatever decision the controller
      // now holds (a reconnect snapshot with no view for this seat leaves it none): the request is
      // released, a closed decision stays closed. The phase and the read wait for the decision in view.
      if (held() && result?.ok !== true) {
        const current = stillCurrent();
        if (current) tell({code:result?.code??'NETWORK_ERROR'});
        if (result && ['DECISION_CLOSED', 'STALE_DECISION'].includes(result.code)) {
          closedDecisionId = captured.decisionId;
          release();
          if (!current) { tell({ code: result.code }); return state(); }
          return setPhase('idle', result.code);
        }
        // #235: proof that this request can never be accepted releases it; the
        // decision itself stays open (it reopens on resume), so no closedDecisionId.
        if (result?.code === 'GAME_PAUSED' && result.cancelled?.decisionId === captured.decisionId
          && result.cancelled?.requestId === captured.requestId) {
          release();
          tell({ code: 'ACTION_CANCELLED' });
          // #403: with no decision in view the read pending now is the one that brings it back.
          if (!current) return state();
          // A status read started before this proof may still report the gate as
          // open; drop it so only a later read can unlock input.
          ++revision;
          return setPhase('paused');
        }
        // Both codes are terminal for this exact request id and digest.
        if (result?.code === 'ACTION_CANCELLED' || result?.code === 'ACTION_REJECTED') {
          release();
          tell({ code: result.code });
        }
        if (current) await reconcile();
      }
    } catch (error) {
      if (stillCurrent()) { tell({code:error.code??error.message});errorCode = error.message; await reconcile(); }
    } finally { sendingCount -= 1; emit(); }
    return state();
  }
}

const NOTICE_MESSAGES={
  GAME_PAUSED:'일시정지로 이 액션을 보내지 못했을 수 있어요. 재개되면 같은 액션을 다시 보내거나 상태를 확인하세요.',
  ACTION_CANCELLED:'일시정지로 이 액션은 취소됐어요. 재개되면 다시 고를 수 있어요.',
  NOT_YOUR_TURN:'지금은 내 차례가 아닙니다.',
  DECISION_CLOSED:'이 차례는 이미 끝났습니다. 다음 차례를 기다려 주세요.',
  STALE_DECISION:'차례가 바뀌었습니다. 현재 화면을 확인하세요.',
  BAD_ACTION:'현재 가능한 액션과 금액을 확인하세요.',
  ILLEGAL_ACTION:'현재 가능한 액션과 금액을 확인하세요.',
  ACTION_REJECTED:'액션이 거절됐습니다. 현재 가능한 액션을 확인하세요.',
  ACTION_ALREADY_RECEIVED:'이미 액션을 접수했습니다. 처리를 기다려 주세요.',
  RATE_LIMIT:'요청이 많습니다. 잠시 후 다시 확인하세요.',
  SESSION_INACTIVE:'게임이 종료되었습니다.',
  STALE_GAME:'게임이 변경됐습니다. 로비에서 현재 게임을 확인하세요.',
  VERSION_MISMATCH:'상태가 바뀌어 다시 맞추고 있습니다.',
  RELAY_UNAVAILABLE:'게임 연결을 복구하고 있습니다. 잠시 기다려 주세요.',
  SESSION_UNAVAILABLE:'게임 연결을 복구하고 있습니다. 잠시 기다려 주세요.',
  STORAGE:'복구 정보를 저장할 수 없습니다. 브라우저 저장 공간을 확인하세요.',
};
export function formatActionNotice(notice) {
  if (!notice) return '';
  return Object.hasOwn(NOTICE_MESSAGES, notice.code) ? NOTICE_MESSAGES[notice.code] : '요청 결과를 확인하지 못했습니다. 연결 상태를 확인해 주세요.';
}
