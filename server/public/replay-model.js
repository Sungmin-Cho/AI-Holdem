/** Rebuilds a finished hand step by step from the replay record the server
 * already sends (shared/hand-replay.js). Pure: no DOM. The engine's own
 * numbers are the check — every action's potTotal / currentBet / maxRaiseTo /
 * callAmount must match the rebuilt state, and at the end
 * start − posted − put + uncalled returns + pot shares must equal endStacks.
 * Any disagreement means the record cannot be drawn faithfully, so the caller
 * falls back to the text list (design §10.1). */
import { actionVerbs } from './replay-format.js';

function fullAnteAttainable(bigBlind, amount) {
  if (!Number.isSafeInteger(bigBlind) || bigBlind < 1) return false;
  for (let percent = 10; percent <= 100; percent += 1) {
    if (Math.max(1, Number((BigInt(bigBlind) * BigInt(percent) + 50n) / 100n)) === amount) return true;
  }
  return false;
}

// A level's blinds may pass 2^53; a post is never more than a starting stack.
function blindRowsMatch(replay, posts) {
  const blinds = replay.blinds;
  if (!Array.isArray(blinds) || blinds.length !== 2 || !blinds.every((blind) => Number.isInteger(blind) && blind >= 1)) return false;
  const position = (row) => replay.positions?.[row?.playerId];
  if (!['SB', 'BTN/SB'].includes(position(posts[0])) || position(posts[1]) !== 'BB') return false;
  return posts.every((row, index) => {
    const start = replay.startStacks?.[row.playerId];
    return Number.isSafeInteger(start) && row.amount === Math.min(start, blinds[index]) && row.allIn === (row.amount === start);
  });
}

const STREET_BOARD = Object.freeze({ preflop: 0, flop: 3, turn: 4, river: 5 });
const STREET_OF_LENGTH = Object.freeze({ 3: 'flop', 4: 'turn', 5: 'river' });
const NEXT_STREET = Object.freeze({ preflop: 'flop', flop: 'turn', turn: 'river' });

function positionRank(label) {
  if (label === 'BTN' || label === 'BTN/SB') return 0;
  if (label === 'SB') return 1;
  if (label === 'BB') return 2;
  if (label === 'UTG') return 3;
  const utg = /^UTG\+(\d+)$/.exec(label ?? '');
  if (utg) return 3 + Number(utg[1]);
  if (label === 'CO') return 99;
  return null;
}

/** Seating order starting at the button (the order positions go round the
 * table). Without positions (legacy records) the live table's seat order is
 * used for the players who were dealt in. */
export function replaySeatOrder(replay, fallbackOrder = []) {
  const players = Object.keys(replay?.startStacks ?? {});
  const known = new Set(players);
  const ranked = players
    .map((playerId) => ({ playerId, rank: positionRank(replay?.positions?.[playerId]) }))
    .filter((row) => row.rank !== null);
  if (ranked.length === players.length && players.length) {
    return ranked.sort((a, b) => a.rank - b.rank).map((row) => row.playerId);
  }
  const ordered = fallbackOrder.filter((playerId) => known.has(playerId));
  for (const playerId of players) if (!ordered.includes(playerId)) ordered.push(playerId);
  return ordered;
}

const isAmount = (value) => Number.isSafeInteger(value) && value >= 0;

// Rules v3 (issue 406): the positions are exactly engine/positions.js's labels for the seats
// dealt in, the button's first, so the turn order and the odd chips are always checked
// (shared/hand-replay.js reads a projection the same way).
function enginePositions(replay, players) {
  const n = players.length;
  const labels = n === 2 ? ['BTN/SB', 'BB']
    : players.map((_, i) => (i < 3 ? ['BTN', 'SB', 'BB'][i] : n >= 5 && i === n - 1 ? 'CO' : `UTG${i === 3 ? '' : `+${i - 3}`}`));
  const round = labels.map((label) => players.find((playerId) => replay.positions?.[playerId] === label));
  return players.every((playerId) => round.includes(playerId)) && round[0] === replay.button;
}
const sum = (values) => values.reduce((total, value) => total + value, 0);
const fail = (reason, at = null) => ({ ok: false, reason, at });

export function buildReplaySteps(replay, { seatOrder } = {}) {
  if (!replay || typeof replay !== 'object' || replay.unavailable === true) return fail('unavailable');
  const startStacks = replay.startStacks ?? {};
  const players = Object.keys(startStacks);
  if (players.length < 2 || !players.every((playerId) => isAmount(startStacks[playerId]))) return fail('start-stacks');
  const known = new Set(players);
  const seats = seatOrder ?? replaySeatOrder(replay);
  if (seats.length !== players.length || !seats.every((playerId) => known.has(playerId))) return fail('seat-order');
  const board = Array.isArray(replay.board) ? replay.board : [];
  if (board.length > 5 || (board.length > 0 && board.length < 3)) return fail('board');

  const stacks = { ...startStacks };
  const bets = Object.fromEntries(players.map((playerId) => [playerId, 0]));
  const contrib = Object.fromEntries(players.map((playerId) => [playerId, 0]));
  const folded = new Set();
  const allIn = new Set();
  // Rules v3 (issue 406): the big-blind ante is dead money - in the pot, never a bet.
  let dead = 0;
  let street = 'preflop';
  let shownBoard = [];
  const steps = [];
  const snapshot = (fields) => {
    const total = sum(Object.values(contrib)) + dead;
    steps.push({
      index: steps.length,
      street,
      board: [...shownBoard],
      stacks: { ...stacks },
      bets: { ...bets },
      pot: total - sum(Object.values(bets)),
      total,
      folded: [...folded],
      allIn: [...allIn],
      actor: null,
      actionIndex: null,
      ...fields,
    });
  };
  const put = (playerId, chips) => {
    stacks[playerId] -= chips;
    bets[playerId] += chips;
    contrib[playerId] += chips;
    if (stacks[playerId] === 0) allIn.add(playerId);
  };
  const collect = () => { for (const playerId of players) bets[playerId] = 0; };

  // Rules versions this model knows: none (legacy), 2, and 3 with its ante rows.
  if (replay.rulesVersion !== undefined && replay.rulesVersion !== 2 && replay.rulesVersion !== 3) return fail('rules');
  const rulesV3 = replay.rulesVersion === 3;
  if (rulesV3 ? !Array.isArray(replay.antes) || replay.antes.length > 1 : replay.antes !== undefined) return fail('ante');
  // A seat is dealt in only with chips (the shared reader's rule for an ante record).
  if (rulesV3 && players.some((playerId) => startStacks[playerId] === 0)) return fail('start-stacks');
  const posts = Array.isArray(replay.posts) ? replay.posts : [];
  for (const post of posts) {
    if (!known.has(post?.playerId) || !isAmount(post.amount) || post.amount > stacks[post.playerId]) return fail('post');
    put(post.playerId, post.amount);
  }
  // Blinds first, then the big blind's ante from what is left (engine startHand): an
  // ante hand posts both blinds, and lists no ante row only when the big blind's post
  // took its whole stack. No ante is more than the big blind (a row means its post was
  // the whole big blind).
  const antes = rulesV3 ? replay.antes : [];
  if (rulesV3 && (posts.length !== 2 || (antes.length === 0 && stacks[posts[1].playerId] !== 0))) return fail('ante');
  // The blind rows are the small and big blind seats the positions name, each posting the
  // level's blind or the whole starting stack when that is less (shared/hand-replay.js).
  if (rulesV3 && !blindRowsMatch(replay, posts)) return fail('ante');
  for (const row of antes) {
    // The closed row the engine writes, paid by the big blind (the last post).
    if (!row || typeof row !== 'object' || Object.keys(row).length !== 3 || typeof row.allIn !== 'boolean'
      || row.playerId !== posts[posts.length - 1]?.playerId) return fail('ante');
    if (!known.has(row?.playerId) || !isAmount(row.amount) || row.amount <= 0 || row.amount > stacks[row.playerId]
      || row.amount > posts[1].amount) return fail('ante');
    stacks[row.playerId] -= row.amount;
    dead += row.amount;
    if (row.allIn !== (stacks[row.playerId] === 0)) return fail('ante');
    // A full ante is the engine's share of the big blind for some percentage 10..100
    // (shared/hand-replay.js fullAnteAttainable; this module is served alone).
    if (!row.allIn && !fullAnteAttainable(posts[1].amount, row.amount)) return fail('ante');
    if (stacks[row.playerId] === 0) allIn.add(row.playerId);
  }
  if (rulesV3 && !enginePositions(replay, players)) return fail('seat-order');
  const bigBlind = Array.isArray(replay.blinds) && isAmount(replay.blinds[1]) ? replay.blinds[1] : Math.max(0, ...posts.map((post) => post.amount));
  let currentBet = bigBlind;
  // The engine's minimum raise: the last full raise's size, a big blind at each street's start.
  let lastRaiseSize = bigBlind;
  snapshot({
    kind: 'deal',
    posts: posts.map((post) => ({ playerId: post.playerId, amount: post.amount })),
    ...(rulesV3 ? { antes: antes.map((row) => ({ playerId: row.playerId, amount: row.amount })) } : {}),
  });

  // Turn order, as the engine keeps it (needsAction / nextNeedingAction /
  // bettingRoundClosed / afterAction). When a round closes and whether the hand
  // is over do not depend on seating, so every record is held to them; who acts
  // next needs the real seating, which the positions give (clockwise from the
  // button) — a legacy record without them skips only that part.
  const positional = players.every((playerId) => positionRank(replay.positions?.[playerId]) !== null) ? replaySeatOrder(replay) : null;
  const acted = new Set();
  // Rules v2 (engine hand.rulesVersion 2, and 3 which only adds the ante): cumulative
  // short all-ins reopen the betting, and a lone player left to act only matches what
  // others can win.
  const rulesV2 = replay.rulesVersion === 2 || rulesV3;
  let actedAt = {};
  let reopenEligible = true, handOver = false, roundClosed = false, toAct = null;
  const canPut = (playerId) => !folded.has(playerId) && stacks[playerId] > 0;
  const actionable = () => players.filter(canPut);
  const stillIn = () => players.filter((playerId) => !folded.has(playerId)).length;
  const betToMatch = (playerId) => {
    const open = actionable();
    if (!rulesV2 || open.length !== 1 || open[0] !== playerId) return currentBet;
    const others = players.filter((id) => id !== playerId && !folded.has(id)).map((id) => bets[id]);
    return others.length ? Math.min(currentBet, Math.max(...others)) : currentBet;
  };
  const needsAction = (playerId) => {
    if (!canPut(playerId)) return false;
    const matched = bets[playerId] >= betToMatch(playerId);
    if (actionable().length === 1) return !matched;
    return !(acted.has(playerId) && matched);
  };
  const nextNeeding = (from) => {
    for (let step = 1; step <= positional.length; step += 1) {
      const playerId = positional[(from + step) % positional.length];
      if (needsAction(playerId)) return playerId;
    }
    return null;
  };
  const bettingClosed = () => {
    if (stillIn() <= 1) return true;
    const open = actionable();
    if (!open.length) return true;
    if (open.length === 1) return bets[open[0]] >= betToMatch(open[0]);
    return open.every((playerId) => acted.has(playerId) && bets[playerId] >= currentBet);
  };
  // Preflop starts left of the big blind. If nobody needs to act (the blinds
  // are all-in), the engine finishes the hand straight from the deal.
  handOver = !players.some(needsAction);
  if (positional && !handOver) {
    const first = positional[(positional.findIndex((playerId) => replay.positions[playerId] === 'BB') + 1) % positional.length];
    toAct = needsAction(first) ? first : null;
    if (toAct === null) return fail('order');
  }

  const actions = Array.isArray(replay.actions) ? replay.actions : [];
  const verbs = actionVerbs(actions);
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    const playerId = action?.playerId;
    if (!known.has(playerId) || folded.has(playerId)) return fail('actor', index);
    // Once everyone else has folded the hand is over, and a player with no
    // chips behind is all-in: neither can act.
    if (players.filter((id) => !folded.has(id)).length < 2 || stacks[playerId] === 0) return fail('actor', index);
    const actionStreet = action.street ?? 'preflop';
    if (!(actionStreet in STREET_BOARD)) return fail('street', index);
    if (handOver || (roundClosed ? actionStreet !== NEXT_STREET[street] : actionStreet !== street)) return fail('order', index);
    if (actionStreet !== street) {
      if (STREET_BOARD[actionStreet] <= STREET_BOARD[street]) return fail('street', index);
      street = actionStreet;
      const collected = sum(Object.values(bets));
      collect();
      currentBet = 0;
      lastRaiseSize = bigBlind;
      const dealt = Array.isArray(action.board) ? action.board : board.slice(0, STREET_BOARD[street]);
      // A new street only adds cards: what was already on the board stays.
      if (dealt.length !== STREET_BOARD[street] || !shownBoard.every((card, at) => dealt[at] === card)) return fail('board', index);
      shownBoard = [...dealt];
      snapshot({ kind: 'street', collected });
      // advanceStreet: bets reset, the first seat after the button that needs to act.
      acted.clear(); actedAt = {}; reopenEligible = true; roundClosed = false;
      if (positional) toAct = nextNeeding(0);
    }
    if (positional && playerId !== toAct) return fail('order', index);
    if (Array.isArray(action.board) && (action.board.length !== STREET_BOARD[street]
      || action.board.some((card, at) => card !== shownBoard[at]))) return fail('board', index);
    // The engine's own pre-action numbers must match the rebuilt state.
    if (action.potTotal !== undefined && action.potTotal !== sum(Object.values(contrib)) + dead) return fail('pot-total', index);
    if (action.currentBet !== undefined && action.currentBet !== currentBet) return fail('current-bet', index);
    if (action.maxRaiseTo !== undefined && action.maxRaiseTo !== bets[playerId] + stacks[playerId]) return fail('max-raise', index);
    if (action.minRaiseTo !== undefined && action.minRaiseTo !== currentBet + lastRaiseSize) return fail('min-raise', index);
    const owed = Math.min(Math.max(0, betToMatch(playerId) - bets[playerId]), stacks[playerId]);
    if (action.callAmount !== undefined && action.callAmount !== owed) return fail('call-amount', index);
    let chips = 0;
    if (action.action === 'fold') folded.add(playerId);
    else if (action.action === 'check') {
      if (owed > 0) return fail('check', index);
    } else if (action.action === 'call') {
      if (owed <= 0 || action.amount !== owed) return fail('call', index);
      chips = owed;
    } else if (action.action === 'raise') {
      if (!isAmount(action.amount) || action.amount <= currentBet) return fail('raise', index);
      // canRaise: an incomplete raise does not reopen the action, and someone must be left to answer.
      const reopenBlocked = acted.has(playerId) && (rulesV2
        ? currentBet - (actedAt[playerId] ?? currentBet) < lastRaiseSize : !reopenEligible);
      if (reopenBlocked || !actionable().some((id) => id !== playerId)) return fail('raise', index);
      chips = action.amount - bets[playerId];
      if (chips <= 0 || chips > stacks[playerId]) return fail('raise', index);
      // A short all-in is the only raise below the minimum (applyAction's rule).
      const minTo = currentBet + lastRaiseSize, maxTo = bets[playerId] + stacks[playerId];
      if (minTo > maxTo ? action.amount !== maxTo : action.amount < minTo) return fail('raise', index);
      if (action.amount >= minTo) {
        lastRaiseSize = action.amount - currentBet;
        reopenEligible = true;
        acted.clear();
        actedAt = {};
      } else reopenEligible = false;
      currentBet = action.amount;
    } else return fail('action', index);
    acted.add(playerId);
    actedAt[playerId] = currentBet;
    if (chips) put(playerId, chips);
    // afterAction: the hand ends, the round goes on, or the next street is due.
    if (stillIn() <= 1) handOver = true;
    else if (!bettingClosed()) { if (positional) toAct = nextNeeding(positional.indexOf(playerId)); }
    else if (actionable().length <= 1 || street === 'river') handOver = true;
    else roundClosed = true;
    snapshot({
      kind: 'action',
      actor: playerId,
      actionIndex: index,
      verb: verbs.get(action) ?? action.action,
      amount: action.action === 'call' || action.action === 'raise' ? action.amount : null,
      put: chips,
    });
  }

  // A record that stops while someone still had to act is incomplete.
  if (!handOver) return fail('order');
  // The final board extends everything shown during the actions.
  if (board.length < shownBoard.length || !shownBoard.every((card, at) => board[at] === card)) return fail('board');
  // Who folded, and whether there was a showdown, must match the record too:
  // a changed check/fold moves no chips, so the arithmetic alone cannot see it.
  const recordedFolds = new Set(Array.isArray(replay.folded) ? replay.folded : []);
  if (recordedFolds.size !== folded.size || [...folded].some((playerId) => !recordedFolds.has(playerId))) return fail('folded');
  const contested = players.filter((playerId) => !folded.has(playerId)).length >= 2;
  if (contested !== Boolean(replay.showdown) || (contested && board.length !== 5)) return fail('showdown');
  // Only a contested hand runs the board out; otherwise it ends as last shown.
  if (!contested && board.length !== shownBoard.length) return fail('board');
  // The engine never removes anyone from its all-in list.
  const recordedAllIn = new Set(Array.isArray(replay.allIn) ? replay.allIn : []);
  if (recordedAllIn.size !== allIn.size || [...allIn].some((playerId) => !recordedAllIn.has(playerId))) return fail('all-in');
  collect();
  // The engine returns an uncalled bet first (finishHand: returnUncalled →
  // runout → showdown → awards), so the runout and showdown already show it.
  // The engine's rule (returnUncalled): the single largest contributor gets
  // back what nobody matched — the gap to the second largest contribution.
  const ranked = players.map((playerId) => contrib[playerId]).sort((a, b) => b - a);
  const top = players.filter((playerId) => contrib[playerId] === ranked[0]);
  const expected = top.length === 1 && ranked[0] > ranked[1] ? { [top[0]]: ranked[0] - Math.max(0, ranked[1]) } : {};
  const returns = replay.uncalledReturns ?? {};
  const given = Object.entries(returns).filter(([, amount]) => amount !== 0);
  if (given.length !== Object.keys(expected).length || given.some(([playerId, amount]) => expected[playerId] !== amount)) return fail('uncalled');
  const returned = [];
  for (const [playerId, amount] of given) {
    if (!known.has(playerId) || !isAmount(amount) || amount > contrib[playerId]) return fail('uncalled');
    stacks[playerId] += amount;
    contrib[playerId] -= amount;
    if (stacks[playerId] > 0) allIn.delete(playerId);
    returned.push({ playerId, amount });
  }
  if (returned.length) snapshot({ kind: 'return', returned });

  // An all-in runout deals the streets nobody acted on.
  for (const length of [3, 4, 5]) {
    if (length <= shownBoard.length || length > board.length) continue;
    street = STREET_OF_LENGTH[length];
    shownBoard = board.slice(0, length);
    snapshot({ kind: 'runout' });
  }

  const reveals = (replay.showdown?.reveals ?? []).filter((row) => known.has(row?.playerId));
  // A showdown shows every pot winner and never a folded hand; everyone still
  // in either shows or mucks, exactly once.
  if ((contested && !reveals.length) || reveals.some((row) => folded.has(row.playerId))) return fail('showdown');
  if (contested) {
    const shownIds = reveals.map((row) => row.playerId);
    const mucked = Array.isArray(replay.showdown?.mucks) ? replay.showdown.mucks : [];
    const accounted = [...shownIds, ...mucked];
    const live = players.filter((playerId) => !folded.has(playerId));
    if (accounted.length !== live.length || new Set(accounted).size !== live.length || live.some((playerId) => !accounted.includes(playerId))) return fail('showdown');
    const potWinners = (Array.isArray(replay.pots) ? replay.pots : []).flatMap((pot) => (Array.isArray(pot?.winners) ? pot.winners.map((row) => row.playerId) : []));
    if (potWinners.some((playerId) => !shownIds.includes(playerId))) return fail('showdown');
  }
  if (reveals.length) {
    snapshot({ kind: 'showdown', reveals: reveals.map((row) => ({ playerId: row.playerId, handName: row.handName ?? null })) });
  }

  const pots = Array.isArray(replay.pots) ? replay.pots : [];
  if (!pots.length || sum(pots.map((pot) => (isAmount(pot?.amount) ? pot.amount : NaN))) !== sum(Object.values(contrib)) + dead) return fail('pots');
  // Each pot, rebuilt from the contributions as engine/sidepots.js buildPots
  // does (one layer per contribution level, merged while the eligible seats
  // stay the same), must be the recorded pot: same count, order, amount, seats.
  const rebuilt = [];
  let previousLevel = 0;
  for (const level of [...new Set(players.map((playerId) => contrib[playerId]).filter((value) => value > 0))].sort((a, b) => a - b)) {
    let amount = 0;
    const eligible = [];
    for (const playerId of players) {
      amount += Math.max(0, Math.min(contrib[playerId], level) - previousLevel);
      if (contrib[playerId] >= level && !folded.has(playerId)) eligible.push(playerId);
    }
    const last = rebuilt.at(-1);
    if (amount > 0) {
      if (last && last.eligible.length === eligible.length && last.eligible.every((playerId) => eligible.includes(playerId))) last.amount += amount;
      else rebuilt.push({ amount, eligible });
    }
    previousLevel = level;
  }
  // The dead ante joins the first pot, which every player still in can win
  // (engine/sidepots.js addDeadMoney).
  if (dead > 0) {
    if (rebuilt.length) rebuilt[0].amount += dead;
    else rebuilt.push({ amount: dead, eligible: players.filter((playerId) => !folded.has(playerId)) });
  }
  // Rules v3 (issue 406): a pot is also named by its index, which is its position.
  if (rebuilt.length !== pots.length || rebuilt.some((pot, at) => pot.amount !== pots[at].amount || (rulesV3 && pots[at].potIndex !== at)
    || !Array.isArray(pots[at].eligible) || pots[at].eligible.length !== pot.eligible.length
    || pot.eligible.some((playerId) => !pots[at].eligible.includes(playerId)))) return fail('pots');
  const awards = [];
  for (const pot of pots) {
    const winners = Array.isArray(pot.winners) ? pot.winners : [];
    if (!winners.length || sum(winners.map((row) => (known.has(row?.playerId) && isAmount(row.share) ? row.share : NaN))) !== pot.amount) return fail('pot-share');
    // Only a hand still in (and eligible for this pot) can win it.
    const eligible = Array.isArray(pot.eligible) ? new Set(pot.eligible) : null;
    if (winners.some((row) => folded.has(row.playerId) || (eligible && !eligible.has(row.playerId)))) return fail('pot-winner');
    // Each winner once, with a positive share; a split pot gives the floor share
    // and the odd chips one each, clockwise from the seat after the button
    // (engine oddChipOrder / awardPots) — that order needs the positions.
    if (new Set(winners.map((row) => row.playerId)).size !== winners.length || winners.some((row) => row.share <= 0)) return fail('pot-winner');
    const shares = winners.map((row) => row.share);
    if (Math.max(...shares) - Math.min(...shares) > 1) return fail('pot-share');
    if (positional) {
      const oddOrder = [...positional.slice(1), positional[0]];
      const ordered = [...winners].sort((a, b) => oddOrder.indexOf(a.playerId) - oddOrder.indexOf(b.playerId));
      const floor = Math.floor(pot.amount / winners.length);
      const odd = pot.amount % winners.length;
      if (ordered.some((row, at) => row.share !== floor + (at < odd ? 1 : 0))) return fail('pot-share');
    }
    for (const row of winners) {
      stacks[row.playerId] += row.share;
      awards.push({ potIndex: pot.potIndex, playerId: row.playerId, share: row.share });
    }
  }
  const endStacks = replay.endStacks ?? {};
  if (!players.every((playerId) => endStacks[playerId] === stacks[playerId])) return fail('end-stacks');
  // Rules v3 (issue 406): a seat not dealt in (out of the tournament) ends with nothing.
  if (rulesV3 && Object.keys(endStacks).some((playerId) => !players.includes(playerId) && endStacks[playerId] !== 0)) return fail('end-stacks');
  for (const playerId of players) contrib[playerId] = 0;
  snapshot({
    kind: 'result',
    returned,
    awards,
    pots: pots.map((pot) => ({
      potIndex: pot.potIndex,
      amount: pot.amount,
      winners: pot.winners.map((row) => ({ playerId: row.playerId, share: row.share })),
    })),
  });
  // The last snapshot has no contributions left: every chip went back or out.
  steps.at(-1).pot = 0;
  steps.at(-1).total = sum(pots.map((pot) => pot.amount));
  return { ok: true, seats, steps, bigBlind, board: [...board] };
}

/** First step of each street (and of the result) for the street chips. */
export function streetStarts(steps) {
  const starts = [];
  for (const step of steps) {
    const key = step.kind === 'result' || step.kind === 'showdown' ? 'result' : step.street;
    if (!starts.some((row) => row.key === key)) starts.push({ key, index: step.index });
  }
  return starts;
}
