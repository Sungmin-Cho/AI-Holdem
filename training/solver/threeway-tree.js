// The betting tree of a three-handed postflop subgame, as street templates (pure).
//
// Players 0, 1 and 2 act in this order on every street. `stacks` is what each can still put in, `commit` what a player has put in
// since the subgame started, and `alive` the players still in the hand, as bits (7: all three). Amounts are big blinds, kept to
// four decimals.
//
// The stacks need not be the same. Who has the least can be all in while the two others go on betting between themselves: what they
// put in above it is a side pot (threeway-utility.js settle). The rules of who may act and how high are the engine's (engine/hand.js,
// rules v2 on), and test/solver-threeway-engine.test.js plays the two against each other:
//   - nobody puts in more than the largest stack that somebody else still in has: the rest would come back
//   - who can put nothing more in is not asked again, and a street on which fewer than two could is dealt without a decision
//   - a bet or raise to less than the least one is possible only all in. It does not open the betting again: who has acted since the
//     last full raise may call it or fold. (The engine lets that player raise once several of them have added up to a full raise. That
//     takes four: with two of three all in there is nobody left to raise.) It does count as one of the raises of the menu
//
// A template is one street from its first decision to its ends: a fold that leaves one player, the river's showdown, or an
// exit to the next street. As in the heads-up kernel (kernel-spot.js) the tree below a card does not depend on the card, so
// one template stands for all of them and where an instance's cells sit in the storage is arithmetic. A street's template
// here also depends on who is still in and on what each player has in, since a player who folded leaves its money there. The
// templates and the layout have the fields kernel-split.js reads (planSplit, sumSlot, resolveAddress), with their meaning
// there, so that a solve is split and addressed by the same code.
import { NODE } from './kernel-base.js';
import { DEFAULT_TREE, STREETS, TREE_LIMITS } from './tree.js';

const { DECISION, FOLD, SHOWDOWN, EXIT } = NODE;
const EPSILON = 1e-6;
const RIVER = STREETS.length - 1;
// Nodes of all templates together. The largest tree of a normalized spot has a fraction of this.
export const MAX_TEMPLATE_NODES = 1_000_000;

const sizes = (bet, raise, maxRaises) => Object.freeze({ bet: Object.freeze(bet), raise: Object.freeze(raise), maxRaises });
/**
 * The sizes a spot may be solved with, in pots, by the number of players still in when the player acts. (`small`: with
 * three in, a bet can only be called or folded to.) The name stands for these numbers in a spot's description: another set
 * of numbers needs another name or another schemaVersion (threeway-spot.js).
 */
export const THREEWAY_TREES = Object.freeze({
  small: Object.freeze({ 3: sizes([0.5], [], 0), 2: sizes([0.5], [0.6], 1) }),
  medium: Object.freeze({ 3: sizes([0.5], [0.6], 1), 2: sizes([0.5], [0.6], 1) }),
  large: Object.freeze({ 3: sizes([0.33, 0.75], [0.6], 1), 2: sizes([0.33, 0.75], [0.6], 2) }),
});

const round4 = (value) => Math.round(value * 10000) / 10000;
/** How many players a set of them has. */
export const playersIn = (alive) => (alive & 1) + ((alive >> 1) & 1) + ((alive >> 2) & 1);

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * The templates of a subgame: { street (index of the first), pot, stacks, deck, root (template id), templates }.
 *   street   'flop', 'turn' or 'river'
 *   sizes    { 3: { bet, raise, maxRaises }, 2: {...} }, as in THREEWAY_TREES
 *   deck     the cards that can still be dealt (ints): with the board and nothing else, all 52
 *   alive    who is in at the start (oracle games; 7 in every spot of the lab)
 *   stacks   what each player can put in; one who can put in nothing is all in already (oracle games)
 *   passive  a player who never bets and never calls (oracle games), or null
 */
export function buildThreewayTemplates({ street, pot, stacks, sizes: table, deck, alive: start = 7, passive = null }) {
  const first = STREETS.indexOf(street);
  if (first < 0 || !(pot > 0) || !Number.isFinite(pot) || !Array.isArray(stacks) || stacks.length !== 3 || !stacks.every((stack) => stack >= 0 && Number.isFinite(stack))) {
    throw coded('SOLVER_SPEC_INVALID', 'street, pot or stacks');
  }
  if (!(playersIn(start) >= 2 && start < 8)) throw coded('SOLVER_SPEC_INVALID', 'players');
  const templates = [];
  const exitsOf = [];
  let nodes = 0;

  const inHand = (alive) => [0, 1, 2].filter((p) => (alive >> p) & 1);
  // The most p can have put in with these players in.
  const capOf = (p, alive) => Math.min(stacks[p], Math.max(...inHand(alive).filter((s) => s !== p).map((s) => stacks[s])));
  // Who can still put something in.
  const activeIn = (commit, alive) => inHand(alive).filter((p) => commit[p] < capOf(p, alive) - EPSILON);

  // What player p may raise the street to: commitment after the action -> kind. The rules of tree.js (presetTargets), with
  // the pot as it would be once the player had called: twice what it takes to be in, and what the third player has put in.
  // (Added up in this order: with nothing from a third player it is the sum tree.js makes, to the last bit, and so is the menu
  // where a size lies exactly on one of the all-in rules' limits.) `lastRaise`: the last full raise of the street, or 0.
  const leastRaise = (lastRaise) => Math.max(lastRaise, TREE_LIMITS.minBetBb);
  function targetsOf(p, commit, alive, lastRaise, raises) {
    const stack = capOf(p, alive);
    const top = Math.max(...commit);
    const toCall = top - commit[p];
    const behind = stack - commit[p];
    const targets = new Map();
    if (p === passive || behind <= toCall + EPSILON) return targets;
    const { bet, raise, maxRaises } = table[playersIn(alive)];
    const facing = toCall > EPSILON;
    if (facing && raises >= maxRaises) return targets;
    const other = [1, 2].map((step) => (p + step) % 3).find((s) => commit[s] === top); // (who folded has put in less)
    const called = pot + 2 * top + commit[3 - p - other];
    for (const fraction of facing ? raise : bet) {
      const increment = Math.max(fraction * called, facing ? leastRaise(lastRaise) : TREE_LIMITS.minBetBb);
      let to = round4(top + increment);
      if (to - commit[p] >= DEFAULT_TREE.allInThreshold * behind || to >= stack - EPSILON) to = stack;
      targets.set(to, to >= stack ? 'allin' : facing ? 'raise' : 'bet');
    }
    if (stack - top <= DEFAULT_TREE.allInMaxSpr * called) targets.set(stack, 'allin');
    return targets;
  }

  // One street's block, nodes in preorder; `runout`: fewer than two of those in can put more in, so that nobody acts.
  function block(streetIndex, commit0, alive0, runout) {
    const list = [];
    const kids = [];
    const meta = [];
    const exits = [];
    const push = (kind, commit, alive) => {
      nodes += 1;
      if (nodes > MAX_TEMPLATE_NODES) throw coded('SOLVER_TOO_LARGE', 'the tree has too many template nodes');
      list.push({ kind, commit: [...commit], alive, player: -1, childStart: 0, childCount: 0, decision: -1, exit: -1 });
      return list.length - 1;
    };
    const close = (commit, alive) => {
      if (streetIndex === RIVER) return push(SHOWDOWN, commit, alive);
      const at = push(EXIT, commit, alive);
      list[at].exit = exits.length;
      exits.push({ commit: [...commit], alive, runout: activeIn(commit, alive).length < 2 });
      return at;
    };
    // `queue`: the players still to act, in order; `raises`: the raises of this street so far, whoever is left; `acted`: the
    // players (bits) who have since the last full raise.
    const decide = (queue, commit, alive, lastRaise, raises, acted) => {
      if (playersIn(alive) === 1) return push(FOLD, commit, alive);
      if (queue.length === 0) return close(commit, alive);
      const [p, ...rest] = queue;
      const at = push(DECISION, commit, alive);
      list[at].player = p;
      list[at].decision = meta.length;
      const top = Math.max(...commit);
      const toCall = top - commit[p];
      const facing = toCall > EPSILON;
      const actions = [];
      const entry = { actions, pot: round4(pot + commit[0] + commit[1] + commit[2]),
        // What the player would pay, which is all it has where that is less than what was bet.
        toCall: round4(Math.max(0, Math.min(top, stacks[p]) - commit[p])), commit: commit.map(round4),
        // The most that somebody had put in when this street began: an amount on screen is read from there.
        base: round4(Math.max(...commit0)) };
      meta.push(entry);
      const children = [];
      const add = (kind, to, child) => { actions.push({ kind, to: to === null ? null : round4(to) }); children.push(child); };
      const now = acted | (1 << p);
      if (facing) {
        add('fold', null, decide(rest, commit, alive & ~(1 << p), lastRaise, raises, now));
        if (p !== passive) {
          const called = [...commit];
          called[p] = Math.min(top, stacks[p]);
          add('call', called[p], decide(rest, called, alive, lastRaise, raises, now));
        }
      } else add('check', null, decide(rest, commit, alive, lastRaise, raises, now));
      const targets = (acted >> p) & 1 ? new Map() : targetsOf(p, commit, alive, lastRaise, raises);
      for (const to of [...targets.keys()].sort((a, b) => a - b)) {
        const next = [...commit];
        next[p] = to;
        const after = [(p + 1) % 3, (p + 2) % 3].filter((s) => ((alive >> s) & 1) && next[s] < stacks[s] - EPSILON);
        const full = to - top >= leastRaise(lastRaise) - EPSILON;
        add(targets.get(to), to, decide(after, next, alive, full ? to - top : lastRaise, facing ? raises + 1 : raises, full ? 1 << p : now));
      }
      list[at].childStart = kids.length;
      list[at].childCount = children.length;
      kids.push(...children);
      return at;
    };
    if (runout) close(commit0, alive0);
    else decide(activeIn(commit0, alive0), commit0, alive0, 0, 0, 0);
    const of = (Type, read) => Type.from(list, read);
    const commitAt = new Float64Array(3 * list.length);
    list.forEach((node, x) => commitAt.set(node.commit, 3 * x));
    templates.push({ id: templates.length, street: streetIndex, alive: alive0, size: list.length, decisions: meta.length, exits: exits.length,
      kind: of(Uint8Array, (node) => node.kind), player: of(Int8Array, (node) => node.player), aliveAt: of(Uint8Array, (node) => node.alive), commitAt,
      childStart: of(Int32Array, (node) => node.childStart), childCount: of(Int32Array, (node) => node.childCount), kids: Int32Array.from(kids),
      decisionIndex: of(Int32Array, (node) => node.decision), exitIndex: of(Int32Array, (node) => node.exit), exitTemplate: new Int32Array(exits.length), meta });
    exitsOf.push(exits);
    return templates.length - 1;
  }

  const root = block(first, [0, 0, 0], start, activeIn([0, 0, 0], start).length < 2);
  // The next streets, breadth first: a template's exits point at templates made after it.
  const byKey = new Map();
  for (let t = 0; t < templates.length; t += 1) {
    exitsOf[t].forEach(({ commit, alive, runout }, e) => {
      const key = `${templates[t].street + 1} ${commit.join(' ')} ${alive} ${runout}`;
      if (!byKey.has(key)) byKey.set(key, block(templates[t].street + 1, commit, alive, runout));
      templates[t].exitTemplate[e] = byKey.get(key);
    });
  }
  return { street: first, pot, stacks: [...stacks], deck: Uint8Array.from(deck), root, templates };
}

/**
 * Where everything sits in the storage for the hand counts [n0, n1, n2]: per template what kernel-spot.js layoutOf says
 * (cells, cellOffset, cardCount, size, dsize, exitBase, exitDBase) and `ends`, the folds and showdowns of one instance with
 * everything below it. Returns { counts, templates, cells, decisionInstances, ends }, the last three of the whole tree.
 */
export function threewayLayout(set, counts) {
  const { templates } = set;
  const out = new Array(templates.length);
  // Later streets first: an exit's template is laid out before the one it leaves.
  for (const id of templates.map((T) => T.id).sort((a, b) => templates[b].street - templates[a].street || a - b)) {
    const T = templates[id];
    const cellOffset = new Int32Array(T.size).fill(-1);
    let cells = 0;
    let ends = 0;
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] === DECISION) { cellOffset[node] = cells; cells += T.childCount[node] * counts[T.player[node]]; } else if (T.kind[node] !== EXIT) ends += 1;
    }
    if (cells > 0x7fffffff) throw coded('SOLVER_TOO_LARGE', 'a street block is too large to address');
    const cardCount = set.deck.length - (T.street - set.street);
    const exitBase = new Float64Array(T.exits);
    const exitDBase = new Float64Array(T.exits);
    let size = cells;
    let dsize = T.decisions;
    for (let e = 0; e < T.exits; e += 1) {
      const child = out[T.exitTemplate[e]];
      exitBase[e] = size;
      exitDBase[e] = dsize;
      size += cardCount * child.size;
      dsize += cardCount * child.dsize;
      ends += cardCount * child.ends;
    }
    if (!Number.isSafeInteger(size)) throw coded('SOLVER_TOO_LARGE', 'the storage is too large to address');
    out[id] = { cells, cellOffset, cardCount, size, dsize, exitBase, exitDBase, ends };
  }
  const root = out[set.root];
  return { counts: [...counts], templates: out, cells: root.size, decisionInstances: root.dsize, ends: root.ends };
}

/** How large the tree of a spot is, whatever its ranges and board: { decisions, ends (folds and showdowns) }. */
export function threewayShape({ street, pot, stacks, tree }) {
  if (!Object.hasOwn(THREEWAY_TREES, tree)) throw coded('SOLVER_SPEC_INVALID', 'tree');
  const cards = 52 - 3 - Math.max(0, STREETS.indexOf(street));
  const set = buildThreewayTemplates({ street, pot, stacks, sizes: THREEWAY_TREES[tree], deck: Array.from({ length: cards }, (_, card) => card) });
  const { decisionInstances, ends } = threewayLayout(set, [0, 0, 0]);
  return { decisions: decisionInstances, ends };
}
