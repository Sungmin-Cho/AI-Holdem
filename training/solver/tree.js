// Betting tree of a heads-up postflop subgame (pure). Player 0 is out of
// position (acts first on every street), player 1 is in position. Amounts are
// in big blinds, kept to four decimals. `pot` is the money already in the
// middle when the subgame starts and `stack` is what each player still has
// behind (the effective stack). A player's `commit` is what they have put in
// since the subgame started.
//
// The tree is an abstraction: only the listed bet and raise sizes exist. A
// solution of this tree is an equilibrium of the abstracted game, not of poker.

export const STREETS = Object.freeze(['flop', 'turn', 'river']);
export const BOARD_CARDS = Object.freeze({ flop: 3, turn: 4, river: 5 });
export const TREE_LIMITS = Object.freeze({
  maxSizesPerSpot: 3,
  maxRaisesPerStreet: 3,
  minSizeFraction: 0.1,
  maxSizeFraction: 3,
  minBetBb: 1,
  maxLineSteps: 8,
});

export const DEFAULT_TREE = Object.freeze({
  bet: Object.freeze([0.33, 0.75]),
  raise: Object.freeze([0.6]),
  maxRaises: 2,
  // A sized action whose added chips are this share of the actor's remaining
  // stack or more becomes an all-in.
  allInThreshold: 0.67,
  // An all-in is offered as its own action when, after the bet in front is
  // called, the stack left behind is at most this many pots.
  allInMaxSpr: 2.5,
});

const SIZED = new Set(['bet', 'raise', 'allin']);
const EPSILON = 1e-6;
// Observed amounts are chips divided by the big blind and kept to four decimals, so a legal minimum raise can come
// out a hair short of the minimum; a check of an observed amount allows that much.
const ROUNDING = 2e-4;
// An observed size this close to a preset size (as a share of the bet) takes that preset's place.
const SAME_SIZE = 0.15;
const round4 = (value) => Math.round(value * 10000) / 10000;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sizeList(value, name) {
  if (!Array.isArray(value) || value.length > TREE_LIMITS.maxSizesPerSpot) throw coded('SOLVER_SPEC_INVALID', `${name} sizes`);
  const out = [];
  for (const size of value) {
    if (typeof size !== 'number' || !Number.isFinite(size)
      || size < TREE_LIMITS.minSizeFraction || size > TREE_LIMITS.maxSizeFraction) throw coded('SOLVER_SPEC_INVALID', `${name} size`);
    const rounded = Math.round(size * 100) / 100;
    if (!out.includes(rounded)) out.push(rounded);
  }
  return out.sort((a, b) => a - b);
}

/** A validated copy of a tree config (defaults filled in). */
export function normalizeTreeConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw coded('SOLVER_SPEC_INVALID', 'tree config');
  for (const key of Object.keys(config)) {
    if (!['bet', 'raise', 'maxRaises', 'allInThreshold', 'allInMaxSpr'].includes(key)) throw coded('SOLVER_SPEC_INVALID', `tree config key ${key}`);
  }
  const maxRaises = config.maxRaises ?? DEFAULT_TREE.maxRaises;
  if (!Number.isInteger(maxRaises) || maxRaises < 0 || maxRaises > TREE_LIMITS.maxRaisesPerStreet) throw coded('SOLVER_SPEC_INVALID', 'maxRaises');
  const allInThreshold = config.allInThreshold ?? DEFAULT_TREE.allInThreshold;
  if (typeof allInThreshold !== 'number' || !(allInThreshold >= 0.3 && allInThreshold <= 1)) throw coded('SOLVER_SPEC_INVALID', 'allInThreshold');
  const allInMaxSpr = config.allInMaxSpr ?? DEFAULT_TREE.allInMaxSpr;
  if (typeof allInMaxSpr !== 'number' || !(allInMaxSpr >= 0 && allInMaxSpr <= 20)) throw coded('SOLVER_SPEC_INVALID', 'allInMaxSpr');
  const bet = sizeList(config.bet ?? [...DEFAULT_TREE.bet], 'bet');
  const raise = sizeList(config.raise ?? [...DEFAULT_TREE.raise], 'raise');
  if (!bet.length) throw coded('SOLVER_SPEC_INVALID', 'at least one bet size');
  // `+ 0` writes -0 as 0 and changes no other number: a spot's digest (canonicalJson) refuses -0.
  return { bet, raise, maxRaises: maxRaises + 0, allInThreshold, allInMaxSpr: allInMaxSpr + 0 };
}

/**
 * The rules of one subgame, as a builder of street blocks shared by buildTree and the solver kernel's templates
 * (training/solver/kernel-tree.js). It keeps the decision list, the terminal and chance counts, the `base` of the
 * street being built and whether the observed line has been placed.
 *
 * `exit(nextStreetIndex, commit, dealt)`, when given, ends a street that both players saw through: the builder
 * returns what it returns instead of dealing the next street (a template's deal exit). Without it the builder deals
 * every card of `deck` not yet dealt, in the order given, as buildTree always has.
 */
export function createBlockBuilder({ pot, stack, config, deck, maxDecisions = Infinity, steps = [], base: startBase = 0, exit = null }) {
  const decisions = [];
  const counts = { terminals: 0, chances: 0 };
  // What each player had in when the street being built began (`base` of its decision nodes): an amount on screen
  // is read from there, a commitment in the tree from the root.
  let base = startBase;
  // Set when the last observed step has been placed in the tree.
  let resolved = steps.length === 0;
  const afterStep = (forced) => {
    const rest = forced.slice(1);
    if (!rest.length) resolved = true;
    return rest;
  };

  const terminalFold = (folder, commit) => {
    counts.terminals += 1;
    return { type: 'fold', folder, amount: pot / 2 + commit[folder] };
  };
  const showdown = (commit) => {
    counts.terminals += 1;
    return { type: 'showdown', amount: pot / 2 + commit[0] };
  };

  // The street is over with both players still in: deal on, or show down.
  const closeStreet = (streetIndex, commit, dealt, forced) => {
    if (forced.length) throw coded('SOLVER_LINE_INVALID', 'the observed line continues past the end of the street');
    if (streetIndex === STREETS.length - 1) return showdown(commit);
    const next = streetIndex + 1;
    if (exit) return exit(next, commit, dealt);
    const allIn = commit[0] >= stack;
    counts.chances += 1;
    const node = { type: 'chance', street: STREETS[next], cards: [], children: [] };
    const outer = base;
    base = commit[0];
    for (const card of deck) {
      if (dealt.includes(card)) continue;
      const cards = [...dealt, card];
      node.cards.push(card);
      node.children.push(allIn ? closeStreet(next, commit, cards, []) : decide(next, 0, commit, 0, 0, false, cards, []));
    }
    base = outer;
    return node;
  };

  // The observed sized action of the player to act, checked against the rules.
  const observedTarget = (step, player, commit, lastRaise) => {
    const other = 1 - player;
    const toCall = commit[other] - commit[player];
    if (typeof step.to !== 'number' || !Number.isFinite(step.to)) throw coded('SOLVER_LINE_INVALID', 'an observed bet has no amount');
    if (stack - commit[player] <= toCall + EPSILON || stack - commit[other] <= EPSILON) throw coded('SOLVER_LINE_INVALID', 'nobody can raise here');
    const to = Math.min(stack, round4(step.to));
    if (to >= stack - EPSILON) return [stack, 'allin'];
    if (step.kind === 'allin') throw coded('SOLVER_LINE_INVALID', 'an observed all-in is smaller than the stack');
    if ((step.kind === 'bet') !== (toCall <= EPSILON)) throw coded('SOLVER_LINE_INVALID', 'an observed bet or raise does not fit the action in front');
    const minimum = toCall > EPSILON ? lastRaise : TREE_LIMITS.minBetBb;
    if (to - commit[other] < minimum - ROUNDING) throw coded('SOLVER_LINE_INVALID', 'an observed bet or raise is below the minimum');
    return [to, step.kind];
  };

  const presetTargets = (player, commit, lastRaise, raises) => {
    const other = 1 - player;
    const toCall = commit[other] - commit[player];
    const behind = stack - commit[player];
    const targets = new Map(); // commitment after the action -> kind
    if (behind <= toCall + EPSILON || stack - commit[other] <= EPSILON) return targets;
    const facing = toCall > EPSILON;
    if (facing && raises >= config.maxRaises) return targets;
    // Pot once the bet in front is called: sizes and the all-in rules are measured against it.
    const called = pot + 2 * commit[other];
    for (const fraction of facing ? config.raise : config.bet) {
      const increment = Math.max(fraction * called, facing ? lastRaise : TREE_LIMITS.minBetBb);
      let to = round4(commit[other] + increment);
      if (to - commit[player] >= config.allInThreshold * behind || to >= stack - EPSILON) to = stack;
      targets.set(to, to >= stack ? 'allin' : facing ? 'raise' : 'bet');
    }
    if (stack - commit[other] <= config.allInMaxSpr * called) targets.set(stack, 'allin');
    return targets;
  };

  function decide(streetIndex, player, commit, lastRaise, raises, checked, dealt, forced) {
    const other = 1 - player;
    const toCall = commit[other] - commit[player];
    const facing = toCall > EPSILON;
    const node = { type: 'decision', id: decisions.length, player, street: STREETS[streetIndex], actions: [], children: [],
      pot: round4(pot + commit[0] + commit[1]), toCall: round4(Math.max(0, toCall)), commit: [round4(commit[0]), round4(commit[1])], base: round4(base) };
    decisions.push(node);
    if (decisions.length > maxDecisions) throw coded('SOLVER_TOO_LARGE', 'the tree has too many decision nodes');
    const step = forced.length ? forced[0] : null;
    if (step) {
      if (step.player !== player) throw coded('SOLVER_LINE_INVALID', 'an observed action is out of turn');
      const allowed = facing ? ['call', 'raise', 'allin'] : ['check', 'bet', 'allin'];
      if (!allowed.includes(step.kind)) throw coded('SOLVER_LINE_INVALID', 'an observed action is not possible here');
    }
    const follow = (kind) => (step && step.kind === kind ? afterStep(forced) : []);
    const add = (kind, to, child) => {
      node.actions.push({ kind, to: to == null ? null : round4(to) });
      node.children.push(child);
    };
    if (facing) {
      add('fold', null, terminalFold(player, commit));
      const called = [...commit];
      called[player] = commit[other];
      add('call', called[player], closeStreet(streetIndex, called, dealt, follow('call')));
    } else if (player === 0 && !checked) {
      add('check', null, decide(streetIndex, 1, commit, 0, raises, true, dealt, follow('check')));
    } else {
      add('check', null, closeStreet(streetIndex, commit, dealt, follow('check')));
    }
    let targets;
    let onLine = null;
    if (step && SIZED.has(step.kind)) {
      const [to, kind] = observedTarget(step, player, commit, lastRaise);
      onLine = to;
      if (step.choice) {
        targets = presetTargets(player, commit, lastRaise, raises);
        // The one preset size nearest to it, if that is near enough, makes way (the smaller one on a tie); an all-in
        // is never merged, in either direction.
        // Distances are compared in the tree's own unit (a ten-thousandth of a big blind), so a tie is a tie.
        if (to < stack && !targets.has(to)) {
          const units = (value) => Math.round(value * 10000);
          let nearest = null;
          for (const preset of [...targets.keys()].sort((a, b) => a - b)) {
            if (preset < stack && (nearest === null || Math.abs(units(preset) - units(to)) < Math.abs(units(nearest) - units(to)))) nearest = preset;
          }
          // "Within 15% of the bet", in whole units on both sides: 100 x distance <= 15 x bet.
          if (nearest !== null && 100 * Math.abs(units(nearest) - units(to)) <= Math.round(SAME_SIZE * 100) * (units(to) - units(commit[other]))) targets.delete(nearest);
        }
        targets.set(to, kind);
      } else {
        targets = new Map([[to, kind]]);
      }
    } else {
      targets = presetTargets(player, commit, lastRaise, raises);
    }
    for (const to of [...targets.keys()].sort((a, b) => a - b)) {
      const next = [...commit];
      next[player] = to;
      add(targets.get(to), to, decide(streetIndex, other, next, to - commit[other], facing ? raises + 1 : raises, false, dealt,
        to === onLine ? afterStep(forced) : []));
    }
    return node;
  }

  return { decide, closeStreet, decisions, counts, get resolved() { return resolved; } };
}

/**
 * Builds the tree.
 *   street   first street of the subgame
 *   pot      chips in the middle at the start (bb)
 *   stack    effective stack behind at the start (bb)
 *   config   normalizeTreeConfig() result
 *   deck     the cards that may be dealt on later streets (ints 0..51, board removed)
 *   line     observed actions on the first street, in order: { player, kind, to }
 *            where kind is check|call|bet|raise|allin and `to` is the player's
 *            commitment after a bet, raise or all-in
 *   observed one more observed sized action at the node the line leads to; it
 *            is added to the tree but is not part of the path
 *   maxDecisions  building stops with SOLVER_TOO_LARGE beyond this many decision nodes
 *
 * A node on the line offers the size that was played and no other sized
 * action: the line is what happened, and next to preset sizes the solution
 * might hardly ever take it, leaving everything below unsolved. The node the
 * line leads to keeps its whole preset menu and gets the observed action as
 * one more choice (in place of a preset size it nearly equals), so that what
 * the player did is compared with the same alternatives whatever they did.
 * Every observed step must be a legal action of the player to act or the
 * build fails with SOLVER_LINE_INVALID.
 *
 * Returns { root, decisions, terminals, chances }.
 */
export function buildTree({ street, pot, stack, config, deck, line = null, observed = null, maxDecisions = Infinity }) {
  if (!STREETS.includes(street)) throw coded('SOLVER_SPEC_INVALID', 'street');
  if (!(pot > 0) || !(stack >= 0) || !Number.isFinite(pot) || !Number.isFinite(stack)) throw coded('SOLVER_SPEC_INVALID', 'pot/stack');
  const steps = [...(line ?? []).map((step) => ({ ...step, choice: false })), ...(observed ? [{ ...observed, choice: true }] : [])];
  if (steps.length > TREE_LIMITS.maxLineSteps + 1) throw coded('SOLVER_LINE_INVALID', 'the observed line is too long');
  const builder = createBlockBuilder({ pot, stack, config, deck, maxDecisions, steps });
  const first = STREETS.indexOf(street);
  let root;
  if (stack > 0) root = builder.decide(first, 0, [0, 0], 0, 0, false, [], steps);
  else {
    if (steps.length) throw coded('SOLVER_LINE_INVALID', 'nobody can act with nothing behind');
    root = builder.closeStreet(first, [0, 0], [], []);
  }
  if (!builder.resolved) throw coded('SOLVER_LINE_INVALID', 'the observed line does not lead to a decision');
  return { root, decisions: builder.decisions, terminals: builder.counts.terminals, chances: builder.counts.chances };
}

/**
 * The path (action indexes) a line follows from the root, or null when the
 * tree has no such action. A sized step matches the action with its amount.
 */
export function pathOfLine(tree, line, stack) {
  const path = [];
  let node = tree.root;
  for (const step of line ?? []) {
    if (node.type !== 'decision' || node.player !== step.player) return null;
    const index = actionIndex(node, step, stack);
    if (index < 0) return null;
    path.push(index);
    node = node.children[index];
  }
  return path;
}

/**
 * Index of the action a step names at a decision node, or -1. A sized step
 * names the action of its kind with its amount to four decimals; an amount at
 * or above the stack is the all-in, whatever the step calls it.
 */
export function actionIndex(node, step, stack) {
  if (!node || node.type !== 'decision' || !step) return -1;
  if (!SIZED.has(step.kind)) return node.actions.findIndex((action) => action.kind === step.kind);
  if (typeof step.to !== 'number' || !Number.isFinite(step.to)) return -1;
  const to = Math.min(stack, round4(step.to));
  const kind = to >= stack - EPSILON ? 'allin' : step.kind;
  return node.actions.findIndex((action) => action.kind === kind && Math.abs(action.to - to) < 5e-5);
}
