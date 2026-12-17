import { shownStackOf } from './final-stacks.js';
import { HOST_ID, humanIdsOf, isHumanSeat } from './seat-roles.js';
import { anteConfigured, anteShareOf } from './hand-replay.js';

export const NARRATION_CODES = Object.freeze({
  LEVEL_UP: ['sb', 'bb'],
  TIMEOUT_CHECK: ['playerId'],
  TIMEOUT_FOLD: ['playerId'],
  RESYNC: [],
  ILLEGAL_RETRY: [],
});

const SEAT_ID_RE = /^(?:user|h[1-8]|p[1-9]\d?)$/;
const CARD_RE = /^[2-9TJQKA][cdhs]$/;
const STREET = new Set(['preflop', 'flop', 'turn', 'river']);
const ACTION = new Set(['fold', 'check', 'call', 'raise']);
const DECISION_ID_RE = /^d-[1-9]\d*-(?:preflop|flop|turn|river)-\d+$/;
const RESULT = new Set(['win', 'lose', 'completed', 'abort']);
// #289: cards written together ("7c2d", "Ah7♣") are separate tokens, but only when the
// whole run stands alone as a word: a run glued to a letter or digit ("STACKS", "7c2d9",
// a hex digest) is not cards, as a single card glued to one ("x7c") is not. Each run
// found is split so every card meets the boundary below.
// #290: a ten is also written "10" ("10h", "10♥"), the spelling Korean prose uses. "10" is
// a number too, so a text is read both ways, with "10" as the ten and without it, and a
// card found in either reading is a card. Read without it, "10♥" is no token and the cards
// after its symbol stand alone, as they did before this rank ("x7c10♥Ks").
const SUIT = '[cdhsCDHS♠♥♦♣♤♡♢♧]';
const READINGS = [
  { rank: '(?:10|[2-9TJQKA])', ten: '(?:T|10)' },
  { rank: '[2-9TJQKA]', ten: 'T' },
].map(({ rank, ten }) => ({
  ten,
  run: new RegExp(`(?:${rank}${SUIT})+`, 'gu'),
  inRun: new RegExp(`(${rank}${SUIT})(?=${rank}${SUIT})`, 'gu'),
}));
const WORD_CHAR = /[A-Za-z0-9]/;
// #290: a short number closed by Hangul right after the cards is a Korean count ("AhKh3벳",
// "Kh2장"), not glue. Only after the run: a number before cards has no such reading, and a
// number that runs on into a letter or past three digits ("7c2d9f", a UUID tail) stays glue.
const KOREAN_COUNT = /\d{1,3}[가-힣]/y;

// Each maximal run of cards is judged as a whole: standing alone it is split into
// bounded cards; glued to a letter or digit at either end, none of it is a card. The mask
// is 'X': still a word character (the glue stays), but no rank (the ten's "10" included),
// no suit in either case and not lower-case, so it never makes a card or reads as the
// English word after an "As". Glue is judged on the original text, never on a mask.
function separateCardRuns(text, reading) {
  return text.replace(reading.run, (run, offset, whole) => {
    const end = offset + run.length;
    KOREAN_COUNT.lastIndex = end;
    const counted = KOREAN_COUNT.test(whole);
    const glued = WORD_CHAR.test(whole[offset - 1] ?? '') || (!counted && WORD_CHAR.test(whole[end] ?? ''));
    if (glued) return 'X'.repeat(run.length);
    const split = run.replace(reading.inRun, '$1 ');
    return counted ? `${split} ` : split;
  });
}

function coded(code, message) {
  return Object.assign(new Error(message || code), { code });
}

function fail(code, message) {
  throw coded(code, message);
}

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function int(value) {
  return Number.isInteger(value);
}

function seatId(value) {
  return typeof value === 'string' && SEAT_ID_RE.test(value);
}

function cards(value) {
  return Array.isArray(value) && value.every((card) => typeof card === 'string' && CARD_RE.test(card));
}

function deepEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function allowKeys(object, allowed) {
  return Object.keys(object).every((key) => allowed.has(key));
}

const VIEW_KEYS = new Set([
  'handNo', 'handInProgress', 'level', 'levelEvery', 'blinds', 'street', 'board',
  'pots', 'seats', 'toAct', 'myCards', 'gameOver', 'legal', 'result', 'dealBias',
  'mode', 'handLimit', 'sessionNet', 'viewer', 'winnerId', 'ante',
]);
const SEAT_KEYS = new Set(['playerId', 'name', 'stack', 'out', 'bet', 'folded', 'allIn', 'isButton', 'kind']);
const POT_KEYS = new Set(['potIndex', 'amount', 'eligible', 'winners']);
const WINNER_KEYS = new Set(['playerId', 'share']);
const LEGAL_KEYS = new Set([
  'stateVersion', 'decisionId', 'handNo', 'street', 'toAct', 'canCheck', 'callAmount',
  'canRaise', 'minRaiseTo', 'maxRaiseTo', 'potTotal', 'handOver', 'gameOver',
  'bustedPlayerIds',
]);

function validateViewShape(view, id) {
  if (!isPlain(view) || !allowKeys(view, VIEW_KEYS)) fail('BAD_VIEWS', `view ${id} has unknown keys`);
  if (!int(view.handNo) || typeof view.handInProgress !== 'boolean' || !int(view.level)
    || !(view.levelEvery === null || int(view.levelEvery))
    || !Array.isArray(view.blinds) || view.blinds.length !== 2 || !view.blinds.every(int)
    || !(view.street === null || STREET.has(view.street))
    || !cards(view.board)
    || !Array.isArray(view.pots) || !Array.isArray(view.seats)
    || !(view.toAct === null || seatId(view.toAct))
    || !cards(view.myCards)
    || typeof view.gameOver !== 'boolean'
    || view.viewer !== id) {
    fail('BAD_VIEWS', `view ${id} failed type schema`);
  }
  if (typeof view.result === 'string' && !RESULT.has(view.result)) fail('BAD_VIEWS', 'result');
  // Rules v3 (issue 406): the table's ante, a positive chip count.
  if (view.ante !== undefined && !(int(view.ante) && view.ante > 0)) fail('BAD_VIEWS', 'ante');
  if (view.street !== undefined && typeof view.street === 'string' && CARD_RE.test(view.street)) {
    fail('BAD_VIEWS', 'street looks like a card');
  }
  if (typeof view.result === 'string' && /[2-9TJQKA][cdhs]/.test(view.result)) {
    fail('BAD_VIEWS', 'result contains cards');
  }
  for (const pot of view.pots) {
    if (!isPlain(pot) || !allowKeys(pot, POT_KEYS) || !int(pot.potIndex) || !int(pot.amount)
      || !Array.isArray(pot.eligible) || !pot.eligible.every(seatId)
      || (pot.winners !== undefined && !Array.isArray(pot.winners))) fail('BAD_VIEWS', 'pot');
    for (const winner of pot.winners ?? []) {
      if (!isPlain(winner) || !allowKeys(winner, WINNER_KEYS) || !seatId(winner.playerId) || !int(winner.share)) {
        fail('BAD_VIEWS', 'pot winner');
      }
    }
  }
  for (const seat of view.seats) {
    if (!isPlain(seat) || !allowKeys(seat, SEAT_KEYS) || !seatId(seat.playerId)
      || typeof seat.name !== 'string' || !int(seat.stack) || typeof seat.out !== 'boolean'
      || !int(seat.bet) || typeof seat.folded !== 'boolean' || typeof seat.allIn !== 'boolean'
      || typeof seat.isButton !== 'boolean' || !['human', 'ai'].includes(seat.kind)) {
      fail('BAD_VIEWS', 'seat');
    }
  }
  if (view.legal !== undefined) {
    const legal = view.legal;
    if (!isPlain(legal) || !allowKeys(legal, LEGAL_KEYS) || !int(legal.stateVersion)
      || typeof legal.decisionId !== 'string' || !DECISION_ID_RE.test(legal.decisionId)
      || !int(legal.handNo) || !STREET.has(legal.street) || !seatId(legal.toAct)
      || typeof legal.canCheck !== 'boolean' || !int(legal.callAmount)
      || typeof legal.canRaise !== 'boolean' || !int(legal.minRaiseTo) || !int(legal.maxRaiseTo)
      || !int(legal.potTotal) || typeof legal.handOver !== 'boolean' || typeof legal.gameOver !== 'boolean'
      || legal.toAct !== id
      || (legal.bustedPlayerIds !== undefined && (!Array.isArray(legal.bustedPlayerIds) || !legal.bustedPlayerIds.every(seatId)))) {
      fail('BAD_VIEWS', `legal for ${id}`);
    }
  }
}

export function validateViewsAgainstEngine(views, { players, engineState, view } = {}) {
  if (!isPlain(views)) fail('BAD_VIEWS', 'views is not an object');
  const playerHumans = (Array.isArray(players) ? players : [])
    .filter((row) => isHumanSeat(row) || row?.playerId === HOST_ID || /^h[1-8]$/.test(row?.playerId))
    .map((row) => row.playerId)
    .sort();
  const seatHumans = humanIdsOf(engineState?.seats ?? []).slice().sort();
  const viewKeys = Object.keys(views).sort();
  if (viewKeys.join(',') !== playerHumans.join(',') || viewKeys.join(',') !== seatHumans.join(',')) {
    fail('BAD_VIEWS', 'views keys do not bind human seats');
  }
  if (view !== undefined && !deepEqual(views[HOST_ID], view)) fail('BAD_VIEWS', 'views.user !== view');
  const source = engineState.hand ?? engineState.lastHand;
  const legalViews = [];
  for (const id of viewKeys) {
    const row = views[id];
    validateViewShape(row, id);
    const expectedCards = source?.holes?.[id] ?? [];
    if (!deepEqual(row.myCards, expectedCards)) fail('BAD_VIEWS', `myCards for ${id}`);
    if (!deepEqual(row.board, source?.board ?? [])) fail('BAD_VIEWS', 'board');
    if (row.handNo !== engineState.handNo) fail('BAD_VIEWS', 'handNo');
    if (row.toAct !== views[viewKeys[0]].toAct) fail('BAD_VIEWS', 'toAct mismatch');
    // Rules v3 (issue 406): an ante game's view shows the game's nominal ante beside the
    // blinds it shows, and any other game's view shows none.
    const ante = engineState.config?.ante;
    const nominal = !ante ? undefined : anteConfigured(ante) ? anteShareOf(row.blinds[1], ante) : null;
    if (row.ante !== nominal) fail('BAD_VIEWS', 'ante does not bind engine');
    for (const seat of row.seats) {
      const engineSeat = engineState.seats.find((entry) => entry.playerId === seat.playerId);
      if (!engineSeat || engineSeat.name !== seat.name || Boolean(engineSeat.out) !== seat.out
        || shownStackOf(engineState, engineSeat) !== seat.stack
        || (isHumanSeat(engineSeat) ? 'human' : 'ai') !== seat.kind) {
        fail('BAD_VIEWS', `seat ${seat.playerId} does not bind engine`);
      }
    }
    if (row.legal) legalViews.push(row);
  }
  const hand = engineState.hand;
  const acting = hand && engineState.seats[hand.toActIdx];
  const expectLegal = Boolean(acting && isHumanSeat(acting));
  if (expectLegal) {
    if (legalViews.length !== 1 || legalViews[0].viewer !== acting.playerId) fail('BAD_VIEWS', 'legal owner');
    const legal = legalViews[0].legal;
    const decisionId = `d-${engineState.handNo}-${hand.street}-${hand.actionIndex}`;
    if (legal.decisionId !== decisionId || legal.stateVersion !== engineState.stateVersion
      || legal.toAct !== acting.playerId) {
      fail('BAD_VIEWS', 'legal identity');
    }
  } else if (legalViews.length !== 0) {
    fail('BAD_VIEWS', 'legal present off-turn');
  }
  return views;
}

export function validateResultHold(hold, view) {
  if (hold === undefined || hold === null) return hold;
  const keys = ['handNo', 'startAt', 'until', 'runoutStepMs', 'runoutStreets'];
  if (!isPlain(hold) || ![Object.prototype, null].includes(Object.getPrototypeOf(hold))
    || Object.keys(hold).length !== keys.length || !keys.every(key => Object.hasOwn(hold, key))
    || !Number.isSafeInteger(hold.handNo) || hold.handNo < 1
    || typeof hold.startAt !== 'string' || typeof hold.until !== 'string'
    || !Number.isFinite(Date.parse(hold.startAt)) || !Number.isFinite(Date.parse(hold.until))
    || Date.parse(hold.until) < Date.parse(hold.startAt)
    || Date.parse(hold.until) - Date.parse(hold.startAt) > 60000
    || !int(hold.runoutStepMs) || hold.runoutStepMs < 0 || hold.runoutStepMs > 5000
    || !int(hold.runoutStreets) || hold.runoutStreets < 0 || hold.runoutStreets > 3
    || view?.handInProgress !== false || view.handNo !== hold.handNo) fail('BAD_RESULT_HOLD');
  return hold;
}

/** A timed tournament's public level clock (design D3.8): the level length,
 * what was left of it at `at`, whether play time was running, and the next
 * level's blinds. Closed shape; anything else is BAD_LEVEL_CLOCK. */
export function validateLevelClock(clock) {
  if (clock === undefined || clock === null) return clock;
  const keys = ['levelMs', 'remainingMs', 'at', 'running', 'nextBlinds'];
  if (!isPlain(clock) || ![Object.prototype, null].includes(Object.getPrototypeOf(clock))
    || Object.keys(clock).length !== keys.length || !keys.every(key => Object.hasOwn(clock, key))
    || !int(clock.levelMs) || clock.levelMs < 60_000 || clock.levelMs > 3_600_000
    || !int(clock.remainingMs) || clock.remainingMs < 0 || clock.remainingMs > clock.levelMs
    || typeof clock.at !== 'string' || !Number.isFinite(Date.parse(clock.at))
    || typeof clock.running !== 'boolean'
    || !Array.isArray(clock.nextBlinds) || clock.nextBlinds.length !== 2
    || !clock.nextBlinds.every(value => Number.isSafeInteger(value) && value > 0) || clock.nextBlinds[0] > clock.nextBlinds[1]) fail('BAD_LEVEL_CLOCK');
  return clock;
}

export function validateTurnDeadline(turnDeadline, nextDecision) {
  if (turnDeadline === undefined || turnDeadline === null) return turnDeadline;
  if (!isPlain(turnDeadline) || typeof turnDeadline.decisionId !== 'string'
    || typeof turnDeadline.at !== 'string' || Number.isNaN(Date.parse(turnDeadline.at))
    || Object.keys(turnDeadline).some((key) => key !== 'decisionId' && key !== 'at')) {
    fail('BAD_TURN_DEADLINE', 'turnDeadline shape');
  }
  if (!nextDecision || turnDeadline.decisionId !== nextDecision.decisionId) {
    fail('BAD_TURN_DEADLINE', 'turnDeadline decisionId');
  }
  return turnDeadline;
}

const EVENT_BASE = new Set(['seq', 'visibility', 'type']);
export const EVENT_SCHEMAS = Object.freeze({
  hand_start: { keys: new Set([...EVENT_BASE, 'handNo', 'level', 'blinds', 'button']), payload: ['handNo', 'level', 'blinds', 'button'] },
  level_up: { keys: new Set([...EVENT_BASE, 'level', 'sb', 'bb']) },
  blinds_posted: { keys: new Set([...EVENT_BASE, 'sb', 'bb', 'posts', 'antes']) },
  street: { keys: new Set([...EVENT_BASE, 'street', 'board']) },
  showdown: { keys: new Set([...EVENT_BASE, 'reveals', 'mucks']) },
  pot_award: { keys: new Set([...EVENT_BASE, 'potIndex', 'amount', 'winners']) },
  bust: { keys: new Set([...EVENT_BASE, 'playerId']) },
  game_over: { keys: new Set([...EVENT_BASE, 'result', 'bustedPlayerIds', 'winnerId']) },
  action: { keys: new Set([...EVENT_BASE, 'playerId', 'action', 'street', 'amount', 'allIn']) },
});

function payloadOf(event) {
  const payload = { ...event };
  delete payload.seq;
  delete payload.visibility;
  delete payload.type;
  return payload;
}

export function validateEventsAgainstEngine(events, engineState) {
  if (events === undefined) return events;
  if (!Array.isArray(events)) fail('BAD_EVENTS', 'events');
  const source = engineState.hand ?? engineState.lastHand;
  for (const event of events) {
    if (!isPlain(event) || event.visibility !== 'public' || !int(event.seq)
      || !EVENT_SCHEMAS[event.type] || !allowKeys(event, EVENT_SCHEMAS[event.type].keys)) {
      fail('BAD_EVENTS', `event ${event?.type ?? '?'}`);
    }
    const type = event.type;
    if (type === 'hand_start') {
      const handNo = engineState.hand ? engineState.handNo : source?.handNo;
      if (!int(event.handNo) || !int(event.level) || !Array.isArray(event.blinds) || !seatId(event.button)
        || event.handNo !== handNo) fail('BAD_EVENTS', 'hand_start');
    } else if (type === 'level_up') {
      if (!int(event.level) || !int(event.sb) || !int(event.bb)) fail('BAD_EVENTS', 'level_up');
    } else if (type === 'blinds_posted') {
      if (!int(event.sb) || !int(event.bb) || !Array.isArray(event.posts)) fail('BAD_EVENTS', 'blinds_posted');
      for (const post of event.posts) {
        if (!isPlain(post) || !seatId(post.playerId) || !int(post.amount) || typeof post.allIn !== 'boolean'
          || !allowKeys(post, new Set(['playerId', 'amount', 'allIn']))) fail('BAD_EVENTS', 'post');
      }
      // Rules v3: at most one big-blind ante row, the same closed shape as a post, and
      // exactly the hand's own rows: an ante hand's event carries them, any other has none.
      if (event.antes !== undefined) {
        if (!Array.isArray(event.antes) || event.antes.length > 1) fail('BAD_EVENTS', 'antes');
        for (const row of event.antes) {
          if (!isPlain(row) || !seatId(row.playerId) || !int(row.amount) || row.amount <= 0 || typeof row.allIn !== 'boolean'
            || !allowKeys(row, new Set(['playerId', 'amount', 'allIn']))) fail('BAD_EVENTS', 'ante');
        }
      }
      // Compared field by field: the rows' key order is not part of their meaning.
      const sameAntes = (rows, own) => Array.isArray(rows) && Array.isArray(own) && rows.length === own.length
        && own.every((want, i) => rows[i]?.playerId === want?.playerId && rows[i]?.amount === want?.amount && rows[i]?.allIn === want?.allIn);
      if (source?.rulesVersion === 3 ? !sameAntes(event.antes, source.antes) : event.antes !== undefined) {
        fail('BAD_EVENTS', 'antes do not match the hand');
      }
    } else if (type === 'street') {
      if (!STREET.has(event.street) || !cards(event.board)) fail('BAD_EVENTS', 'street');
      const board = source?.board ?? [];
      if (event.board.length > board.length || event.board.some((card, i) => card !== board[i])) {
        fail('BAD_EVENTS', 'street.board prefix');
      }
      const expectedStreet = { 0: 'preflop', 3: 'flop', 4: 'turn', 5: 'river' }[event.board.length];
      if (expectedStreet && event.street !== expectedStreet) fail('BAD_EVENTS', 'street length');
    } else if (type === 'showdown') {
      if (engineState.hand !== null) fail('BAD_EVENTS', 'showdown while hand open');
      if (!deepEqual({ reveals: event.reveals, mucks: event.mucks }, engineState.lastHand?.showdown)) {
        fail('BAD_EVENTS', 'showdown payload');
      }
    } else if (type === 'pot_award') {
      if (engineState.hand !== null) fail('BAD_EVENTS', 'pot_award while hand open');
      const pot = engineState.lastHand?.pots?.[event.potIndex];
      if (!pot || pot.amount !== event.amount || !deepEqual(pot.winners, event.winners)) {
        fail('BAD_EVENTS', 'pot_award');
      }
    } else if (type === 'bust') {
      if (engineState.hand !== null || !seatId(event.playerId)) fail('BAD_EVENTS', 'bust');
    } else if (type === 'game_over') {
      if (engineState.hand !== null) fail('BAD_EVENTS', 'game_over while hand open');
      if (event.result !== engineState.result) fail('BAD_EVENTS', 'game_over result');
      if (event.winnerId !== undefined && event.winnerId !== engineState.winnerId) fail('BAD_EVENTS', 'winnerId');
    } else if (type === 'action') {
      if (!seatId(event.playerId) || !ACTION.has(event.action) || !STREET.has(event.street)) {
        fail('BAD_EVENTS', 'action');
      }
    }
  }
  return events;
}

export function validateMessages(messages, { multi } = {}) {
  if (messages === undefined) return messages;
  if (!Array.isArray(messages)) fail('BAD_MESSAGES', 'messages');
  for (const message of messages) {
    if (!isPlain(message) || message.type !== 'narration') fail('BAD_MESSAGES', 'type');
    if (typeof message.text === 'string') {
      if (multi) fail('BAD_MESSAGES', 'legacy text');
      continue;
    }
    if (typeof message.code !== 'string' || !(message.code in NARRATION_CODES)) fail('BAD_MESSAGES', 'code');
    const allowed = new Set(NARRATION_CODES[message.code]);
    const params = message.params ?? {};
    if (!isPlain(params) || !allowKeys(params, allowed)) fail('BAD_MESSAGES', 'params');
    for (const [key, value] of Object.entries(params)) {
      if (!(int(value) || seatId(value))) fail('BAD_MESSAGES', `param ${key}`);
    }
  }
  return messages;
}

function walkStrings(value, visit) {
  if (typeof value === 'string') visit(value);
  else if (Array.isArray(value)) value.forEach((entry) => walkStrings(entry, visit));
  else if (isPlain(value)) Object.values(value).forEach((entry) => walkStrings(entry, visit));
}

export function hostTextFieldsOf(body) {
  const fields = [];
  for (const note of body.coach ?? []) {
    // #292: a coach note always names its hand (the loop's own and a migrated one alike);
    // one that does not is refused, not skipped.
    const handNo = note?.handNo;
    walkStrings(note, (text) => fields.push({ handNo, text, strict: true }));
  }
  for (const item of body.training ?? []) {
    walkStrings(item, (text) => fields.push({ handNo: item?.handNo, text }));
  }
  const annotations = body.trainingAnnotations;
  const rows = Array.isArray(annotations) ? annotations : Object.values(annotations ?? {}).flatMap((fieldsMap) => Object.values(fieldsMap ?? {}));
  for (const row of rows) {
    // #289: an annotation always names its hand; one that does not is checked, not skipped.
    if (typeof row?.value === 'string') fields.push({ handNo: annotationHandNo(row?.evaluationId), text: row.value, strict: true });
  }
  return fields;
}

// #289: the decision segment of an evaluationId names the hand. A hand that cannot be read
// from it (d-0, no decision segment) is null, which fails closed like a missing record.
function annotationHandNo(evaluationId) {
  const match = typeof evaluationId === 'string' ? /:d-(\d+)-/.exec(evaluationId) : null;
  const handNo = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(handNo) && handNo >= 1 ? handNo : null;
}

// The roster shapes the literal collector accepts: an array or { players: [...] }. Null for
// anything else.
export function rosterListOf(players) {
  if (Array.isArray(players)) return players;
  return Array.isArray(players?.players) ? players.players : null;
}

export function sessionHasParticipants(players) {
  const list = rosterListOf(players) ?? [];
  return list.some((row) => row?.playerId !== HOST_ID && (isHumanSeat(row) || /^h[1-8]$/.test(row?.playerId)));
}

// #292: whether a session has participants. A roster that can be read decides, unless the
// engine's seats say otherwise: then neither does. A roster that cannot be read (corrupt,
// unreadable, the wrong shape, a row that is not a player) or is absent is no evidence of a
// session without them: the
// seats decide, and only a directory with neither file is solo. Each input is what was read,
// `undefined` for a file that does not exist and `null` for one that could not be read.
// 'unknown' when nothing can say.
// A roster list whose every row is a player with its own id; null for one with a row that is
// not (a corrupt row is no evidence of anything).
export function usableRosterOf(roster) {
  const list = rosterListOf(roster);
  if (!list) return null;
  const ids = new Set();
  for (const row of list) {
    if (!isPlain(row) || typeof row.playerId !== 'string' || !row.playerId || ids.has(row.playerId)) return null;
    ids.add(row.playerId);
  }
  return list;
}

export function participantSessionOf({ roster, seats } = {}) {
  const list = usableRosterOf(roster);
  const seated = Array.isArray(seats) ? sessionHasParticipants(seats) : null;
  if (list) {
    const listed = sessionHasParticipants(list);
    if (seated !== null && seated !== listed) return 'unknown';
    return listed ? 'multi' : 'solo';
  }
  if (seated !== null) return seated ? 'multi' : 'solo';
  return roster === undefined && seats === undefined ? 'solo' : 'unknown';
}

const SUIT_SYMBOLS = { s: '♠♤', h: '♥♡', d: '♦♢', c: '♣♧' };

export function cardTokenLeaks(text, cardList) {
  if (typeof text !== 'string' || !text) return false;
  return READINGS.some((reading) => readingLeaks(separateCardRuns(text, reading), cardList, reading.ten));
}

function readingLeaks(text, cardList, ten) {
  for (const card of cardList) {
    if (typeof card !== 'string' || !CARD_RE.test(card)) continue;
    const rank = card[0] === 'T' ? ten : card[0];
    const suit = card[1];
    // A suit symbol is checked on its own: an English "As" elsewhere never hides an "A♠".
    if (new RegExp(`(?<![A-Za-z0-9])${rank}[${SUIT_SYMBOLS[suit]}](?![A-Za-z0-9])`, 'u').test(text)) return true;
    // A suit letter in either case. Only "As" followed by a lower-case word is the English
    // word; that exemption covers that occurrence alone.
    const letter = new RegExp(`(?<![A-Za-z0-9])${rank}[${suit}${suit.toUpperCase()}](?![A-Za-z0-9])`, 'g');
    for (const match of text.matchAll(letter)) {
      if (match[0] === 'As' && /^\s+[a-z]/.test(text.slice(match.index + 2))) continue;
      return true;
    }
  }
  return false;
}

function hiddenParticipantCards(record, humanIds) {
  const revealed = new Set((record?.showdown?.reveals ?? []).map((row) => row.playerId));
  const ids = humanIds ?? Object.keys(record?.holes ?? {}).filter((id) => /^h[1-8]$/.test(id));
  const cards = [];
  for (const id of ids) {
    if (id === HOST_ID || revealed.has(id)) continue;
    if (Array.isArray(record?.holes?.[id])) cards.push(...record.holes[id]);
  }
  return cards;
}

export function assertHostText(body, lookupRecord) {
  for (const field of hostTextFieldsOf(body)) {
    if (!Number.isInteger(field.handNo)) {
      if (field.strict) fail('FORBIDDEN_LITERAL_UNAVAILABLE', 'annotation hand');
      continue;
    }
    const record = lookupRecord(field.handNo);
    if (!record) fail('FORBIDDEN_LITERAL_UNAVAILABLE', `hand ${field.handNo}`);
    const ids = humanIdsOf(record.seats ?? []).filter((id) => id !== HOST_ID);
    if (cardTokenLeaks(field.text, hiddenParticipantCards(record, ids.length ? ids : undefined))) {
      fail('FORBIDDEN_LITERAL', 'host text');
    }
  }
}

// #289: an annotation restored from a snapshot, its history or the training queue meets
// the same hand-scoped participant-card rule as one published live. True means drop it.
export function hostAnnotationLeaks(row, lookupRecord) {
  try {
    assertHostText({ trainingAnnotations: [row] }, lookupRecord);
    return false;
  } catch {
    return true;
  }
}

// #290: a coach note restored from a snapshot or its history is judged as one published
// today, so a note an earlier version accepted is not shown again. A note that names no
// hand cannot be judged. True means the host must not see it.
export function hostCoachLeaks(note, lookupRecord) {
  if (!Number.isSafeInteger(note?.handNo) || note.handNo < 1) return true;
  try {
    assertHostText({ coach: [note] }, lookupRecord);
    return false;
  } catch {
    return true;
  }
}

// #292: the machine review quotes coach notes in one section, a line per note. Until this
// version the section was headed "### 핸드별 코치 노트 요약" and quoted every published note
// under whatever rule had accepted it, and a review is sealed as written. From this version
// the section is headed REVIEW_COACH_HEADING and holds only lines the current rule passes,
// judged when the review is written (the quoted line itself as well as the note). When a
// session with participants shows a review, an old section is withheld whole: what is hidden
// then depends on the review's form alone, never on whose cards are hidden, so it tells the
// host nothing about them. Nothing else in a review quotes a note (the LLM stages are never
// given one); an LLM text that copies the old heading only hides its own section. The stored
// review is never changed.
export const REVIEW_COACH_HEADING = '### 코치 노트 요약';
const LEGACY_REVIEW_COACH_HEADING = '### 핸드별 코치 노트 요약';
export const REVIEW_SECTION_WITHHELD = '- 이전 버전에서 만든 코치 노트 요약이라 현재 공개 규칙으로 확인할 수 없어 표시하지 않습니다.';
const MARKDOWN_HEADING = /^#{1,6}\s/;

export function hostReviewText(review) {
  if (typeof review !== 'string') return review;
  const out = [];
  let inSection = false;
  let replaced = false;
  let changed = false;
  for (const raw of review.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (MARKDOWN_HEADING.test(line)) {
      inSection = line.trim() === LEGACY_REVIEW_COACH_HEADING;
      replaced = false;
      out.push(raw);
    } else if (!inSection || line.trim() === '') {
      out.push(raw);
    } else {
      changed = true;
      if (!replaced) out.push(REVIEW_SECTION_WITHHELD);
      replaced = true;
    }
  }
  return changed ? out.join('\n') : review;
}

export function projectForSeat(payload, seat) {
  if (!payload || typeof payload !== 'object') return {};
  if (seat === HOST_ID) {
    const out = { ...payload };
    delete out.views;
    return out;
  }
  const projected = {};
  if (payload.views?.[seat] !== undefined) projected.view = payload.views[seat];
  if (payload.events !== undefined) projected.events = payload.events;
  if (payload.messages !== undefined) projected.messages = payload.messages;
  if (payload.turnDeadline !== undefined) projected.turnDeadline = payload.turnDeadline;
  if (payload.resultHold !== undefined) projected.resultHold = payload.resultHold;
  if (payload.levelClock !== undefined) projected.levelClock = payload.levelClock;
  return projected;
}

export function nextDecisionFromViews(views) {
  if (!isPlain(views)) return null;
  for (const view of Object.values(views)) {
    if (view?.legal?.decisionId) {
      return { decisionId: view.legal.decisionId, toAct: view.legal.toAct ?? HOST_ID };
    }
  }
  return null;
}
