import { validateCanonicalHand } from './contracts.js';

function streetHeader(street) {
  if (street === 'flop') return '*** FLOP ***';
  if (street === 'turn') return '*** TURN ***';
  if (street === 'river') return '*** RIVER ***';
  return null;
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function formatCards(cards) {
  return `[${(cards ?? []).join(' ')}]`;
}

function boardCount(street) {
  if (street === 'flop') return 3;
  if (street === 'turn') return 4;
  if (street === 'river') return 5;
  return 0;
}

function streetFromBoard(board) {
  const n = board?.length ?? 0;
  if (n >= 5) return 'river';
  if (n >= 4) return 'turn';
  if (n >= 3) return 'flop';
  return 'preflop';
}

// PokerStars shows the earlier board, then the new card in its own brackets:
// *** TURN *** [2c 7d 9h] [3s].
function streetLine(board, street) {
  const n = boardCount(street);
  if (street === 'flop') return `${streetHeader(street)} ${formatCards(board.slice(0, 3))}`;
  return `${streetHeader(street)} ${formatCards(board.slice(0, n - 1))} ${formatCards(board.slice(n - 1, n))}`;
}

function emitStreetHeaders(lines, board, fromStreet, toStreet) {
  const order = ['preflop', 'flop', 'turn', 'river'];
  const start = order.indexOf(fromStreet);
  const end = order.indexOf(toStreet);
  if (start < 0 || end < 0) return;
  for (let i = start + 1; i <= end; i += 1) {
    const street = order[i];
    if ((board?.length ?? 0) >= boardCount(street)) lines.push(streetLine(board, street));
  }
}

// Engine hand names are Korean; hand-history tools expect English.
const HAND_NAMES_EN = Object.freeze({
  '하이 카드': 'high card', '원페어': 'a pair', '투페어': 'two pair', '트리플': 'three of a kind',
  '스트레이트': 'a straight', '플러시': 'a flush', '풀하우스': 'a full house', '포카드': 'four of a kind',
  '스트레이트 플러시': 'a straight flush', '로열 스트레이트 플러시': 'a royal flush',
});

function isAllInAction(hand, action, index) {
  if (action.action !== 'call' && action.action !== 'raise') return false;
  if (!(hand.allIn ?? []).includes(action.playerId)) return false;
  return !(hand.actions ?? []).slice(index + 1).some(
    (later) => later.playerId === action.playerId
      && (later.action === 'call' || later.action === 'raise'),
  );
}

function formatActionLine(hand, action, index) {
  const suffix = isAllInAction(hand, action, index) ? ' and is all-in' : '';
  if (action.action === 'fold') return `${action.playerId}: folds`;
  if (action.action === 'check') return `${action.playerId}: checks`;
  if (action.action === 'call') return `${action.playerId}: calls ${action.amount}${suffix}`;
  if (action.action === 'raise') {
    const currentBet = action.currentBet;
    if (Number.isFinite(currentBet) && currentBet === 0) {
      return `${action.playerId}: bets ${action.amount}${suffix}`;
    }
    if (Number.isFinite(currentBet)) {
      return `${action.playerId}: raises ${action.amount - currentBet} to ${action.amount}${suffix}`;
    }
    throw coded('EXPORT_CONTRACT_VIOLATION', 'raise action에 currentBet이 없습니다.');
  }
  return null;
}

// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function renderPokerStars(canonical, { gameId = '1', exportedAt = '2026/09/01 0:00:00 ET' } = {}) {
  const lines = [];
  const warnings = [];
  for (const given of canonical.hands) {
    // Each hand is read once (issue 406): the copy is what is checked and what is printed, so
    // a row that reads one way for the check cannot print another. A hand that cannot be
    // copied, or whose copy lacks one of its fields, is not printed.
    let hand;
    try {
      hand = structuredClone(given);
      if (Reflect.ownKeys(given).some((key) => !Object.hasOwn(hand, key))) throw new Error('a field was lost');
    } catch {
      warnings.push({ handNo: null, exportStatus: 'unsupported', reason: 'hand is not readable' });
      continue;
    }
    const blinds = hand.blinds ?? [50, 100];
    const seats = hand.seats ?? [];
    if (seats.length < 2) {
      warnings.push({ handNo: hand.handNo, exportStatus: 'unsupported', reason: 'not enough seats' });
      continue;
    }
    // An ante hand (issue 406) is printed only as the exporter's own check reads it: its
    // ante line and pots must agree, whoever built the canonical payload.
    if (Object.hasOwn(hand, 'rulesVersion') || Object.hasOwn(hand, 'antes')) {
      const verdict = validateCanonicalHand(hand);
      if (verdict.exportStatus !== 'ok') {
        warnings.push({ handNo: hand.handNo, exportStatus: 'unsupported', reason: verdict.reason });
        continue;
      }
    }
    lines.push(`PokerStars Hand #AIH${gameId}-${hand.handNo}: Hold'em No Limit (${blinds[0]}/${blinds[1]} PLAY) - ${exportedAt}`);
    // Real table seats when the record carries them; older records number by deal order.
    const table = Array.isArray(hand.tableSeats) && seats.every((seat) => hand.tableSeats.includes(seat.playerId))
      ? hand.tableSeats : seats.map((seat) => seat.playerId);
    const seatNo = (playerId) => table.indexOf(playerId) + 1;
    const buttonSeat = seatNo(hand.button);
    lines.push(`Table 'AI-Holdem' ${table.length}-max Seat #${buttonSeat || 1} is the button`);
    [...seats].sort((a, b) => seatNo(a.playerId) - seatNo(b.playerId)).forEach((seat) => {
      lines.push(`Seat ${seatNo(seat.playerId)}: ${seat.playerId} (${seat.stack} in chips)`);
    });
    const posts = hand.posts ?? [];
    // Rules v3 big-blind ante (issue 406): its line comes first, as hand-history readers
    // expect antes before the blinds. The engine takes the blind first, so the all-in
    // mark follows the order printed here: a payment is all-in when it empties what is
    // left of the starting stack. Without an ante the blinds keep their own flags.
    const antes = hand.antes ?? [];
    const left = antes.length ? Object.fromEntries(seats.map((seat) => [seat.playerId, seat.stack])) : null;
    const allInAfter = (playerId, amount, flag) => {
      if (!left) return flag;
      left[playerId] -= amount;
      return left[playerId] === 0;
    };
    for (const row of antes) {
      const extra = allInAfter(row.playerId, row.amount, row.allIn) ? ' and is all-in' : '';
      lines.push(`${row.playerId}: posts the ante ${row.amount}${extra}`);
    }
    if (posts[0]) {
      const extra = allInAfter(posts[0].playerId, posts[0].amount, posts[0].allIn) ? ' and is all-in' : '';
      lines.push(`${posts[0].playerId}: posts small blind ${posts[0].amount}${extra}`);
    }
    if (posts[1]) {
      const extra = allInAfter(posts[1].playerId, posts[1].amount, posts[1].allIn) ? ' and is all-in' : '';
      lines.push(`${posts[1].playerId}: posts big blind ${posts[1].amount}${extra}`);
    }
    let street = 'preflop';
    lines.push('*** HOLE CARDS ***');
    if (hand.heroCards?.length) lines.push(`Dealt to user ${formatCards(hand.heroCards)}`);
    const actions = hand.actions ?? [];
    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i];
      if (action.street && action.street !== street) {
        emitStreetHeaders(lines, hand.board, street, action.street);
        street = action.street;
      }
      const line = formatActionLine(hand, action, i);
      if (line) lines.push(line);
    }

    for (const [pid, amount] of Object.entries(hand.uncalledReturns ?? {})) {
      if (amount > 0) lines.push(`Uncalled bet (${amount}) returned to ${pid}`);
    }

    const remaining = streetFromBoard(hand.board);
    if (remaining !== street) emitStreetHeaders(lines, hand.board, street, remaining);

    const showdown = hand.showdown;
    const hasShowdown = Boolean(
      (showdown?.reveals?.length ?? 0) > 0 || (showdown?.mucks?.length ?? 0) > 0,
    );
    if (hasShowdown) {
      lines.push('*** SHOW DOWN ***');
      for (const reveal of showdown.reveals ?? []) {
        const name = reveal.handName ? ` (${HAND_NAMES_EN[reveal.handName] ?? reveal.handName})` : '';
        lines.push(`${reveal.playerId}: shows ${formatCards(reveal.cards)}${name}`);
      }
      for (const pid of showdown.mucks ?? []) {
        lines.push(`${pid}: mucks`);
      }
    }

    const pots = hand.pots ?? [];
    const split = pots.length > 1;
    for (const pot of pots) {
      for (const winner of pot.winners ?? []) {
        if (winner?.playerId == null || winner.share == null) continue;
        const source = (pot.potIndex ?? 0) === 0 ? (split ? 'main pot' : 'pot') : `side pot-${pot.potIndex}`;
        lines.push(`${winner.playerId} collected ${winner.share} from ${source}`);
      }
    }

    const pot = pots.reduce((sum, item) => sum + (item.amount ?? 0), 0);
    lines.push('*** SUMMARY ***');
    const parts = split
      ? ` Main pot ${pots[0].amount ?? 0}.${pots.slice(1).map((item) => ` Side pot-${item.potIndex} ${item.amount ?? 0}.`).join('')}`
      : '';
    lines.push(`Total pot ${pot}${parts} | Rake 0`);
    if (hand.board?.length) lines.push(`Board ${formatCards(hand.board)}`);
    lines.push('');
  }
  return { text: lines.join('\n'), warnings };
}
