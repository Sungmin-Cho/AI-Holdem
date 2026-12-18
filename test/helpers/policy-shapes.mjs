// #397: the decisions the lobby's own policy brings the host to, and the sweep that found them. The lists
// below are not written by hand: test/table-display-contract.test.js plays the sweep again and holds them to
// what it finds, and its failure prints the lists to commit when the policy or the engine changes.
import { createHash } from 'node:crypto';
import { applyAction, blindsForLevel, createGame, legalFor, startHand } from '../../engine/hand.js';
import { snapshotDecision } from '../../engine/decision.js';
import { PERSONA_PROFILES, generatePersonas } from '../../engine/personas.js';
import { viewFor } from '../../engine/views.js';
import { seedFrom, xorshift32 } from '../../shared/poker-eval.js';
import { gameEpochOf } from '../../publish-contract.js';
import { HOST_ID } from '../../shared/seat-roles.js';
import { decide } from '../../tools/policy-player.js';
import { assignmentFor } from '../../training/policies/catalog.js';
import { PERSONA_ARCHETYPES_V3, personaConfigV3 } from '../../training/policies/personas-v3.js';
import { distributionV3 } from '../../training/policies/strategy-v3.js';
import { mulberry32 } from './fixtures.js';

// The AI seats as the lobby's policy v3 personas: one archetype a seat, rotated by `seed`. Each action is one of
// the persona's distribution at the decision as the loop peeks it (engine/cli.js decision-peek: the blinds of
// the current level), drawn by a stream of its own, seeded by `stream`, where the loop draws from its policy
// seed (tools/policy-player.js decide): any action drawn here is one the loop can draw. `draw` takes the
// stream's next number in [0, 1). `archetypes` names each seat's (the policy the lobby assigns to it,
// training/policies/catalog.js assignmentFor, is the persona's).
export function policySeats({ seed, stream, aiCount = 5 }) {
  const next = xorshift32(seedFrom(stream)), draw = () => next() / 2 ** 32;
  const archetypes = Object.fromEntries(Array.from({ length: aiCount }, (_, i) => [`p${i + 1}`, PERSONA_ARCHETYPES_V3[(i + 1 + seed) % PERSONA_ARCHETYPES_V3.length]]));
  const personas = Object.fromEntries(Object.entries(archetypes).map(([playerId, archetype]) => [playerId, personaConfigV3(archetype)]));
  return { draw, archetypes,
    pick(state) {
      const legal = legalFor(state), at = draw();
      const items = distributionV3(snapshotDecision(state, legal.toAct, null, { blinds: blindsForLevel(state.level, state.config.blinds0), legal }), legal, personas[legal.toAct]);
      let sum = 0;
      const { action, amount } = items.find(({ frequency }) => at < (sum += frequency)) ?? items.at(-1);
      return { action, amount: action === 'raise' ? amount : undefined };
    } };
}

// A new policy game as init writes it, out of a game `createGame` made: the engine state with the policy runtime,
// a policy seed (from `stream`, where init draws one) and the session's token (engine/game-archive.js:432-455);
// and the roster, the host and then each AI seat as the persona of its archetype (engine/personas.js
// generatePersonas: the speech and personality are the archetype's), with the policy the loop stamps for it
// before the first hand (tools/policy-player.js stampPlayerPolicies).
export function policyGame(game, { stream, sessionToken, archetypes, hostName = '나' }) {
  const state = { ...game, config: { ...game.config, opponentRuntime: 'policy' }, policySeed: createHash('sha256').update(`policy:${stream}`).digest('hex'), sessionToken };
  const players = state.seats.map(({ playerId, name }, seat) => (playerId === HOST_ID ? { playerId, seat, name: hostName, kind: 'human' }
    : { playerId, seat, name, agentHandle: `player-${playerId}`, ...PERSONA_PROFILES[archetypes[playerId]], archetype: archetypes[playerId], kind: 'ai',
      policy: assignmentFor(archetypes[playerId]) }));
  return { state, players };
}

// What the loop plays for the AI seat to act in a policy game (tools/game-loop.js decideWithPolicy): the seat's
// policy decides on the decision as decision-peek gives it, drawn from the game's policy seed and epoch, and the
// action goes to the engine with the policy's metadata.
export function loopChoice(state, players) {
  const legal = legalFor(state), seat = players.find(({ playerId }) => playerId === legal.toAct);
  const snapshot = snapshotDecision(state, legal.toAct, null, { blinds: blindsForLevel(state.level, state.config.blinds0), legal });
  const { action, amount, policyId, policyVersion, sampledProbability, reasonCode } = decide({ snapshot, legal, policy: seat.policy, policySeed: state.policySeed,
    gameEpoch: gameEpochOf(state.sessionToken), derived: {} });
  return { action, amount: action === 'raise' ? amount : undefined, policyMeta: { policyId, policyVersion, sampledProbability, reasonCode } };
}

// A decision's shape is what the host's view of the table shows: the host's position, each other seat by its
// state (folded, all-in, its bet: none, the small blind, the big blind, the most bet, or less than the most),
// and what the host can raise.
export const tableShape = (view) => {
  const [small, big] = view.blinds, most = Math.max(...view.seats.map(({ bet }) => bet));
  const host = view.seats.find(({ playerId }) => playerId === HOST_ID);
  const state = (seat) => (seat.folded ? 'folded' : seat.allIn ? 'all-in' : seat.bet === 0 ? '0' : seat.bet === small ? 'sb'
    : seat.bet === big ? 'bb' : seat.bet === most ? 'max' : 'below-max');
  const position = host.bet === big ? 'BB' : host.bet === small ? 'SB' : 'none';
  return `${position} | ${view.seats.filter(({ playerId }) => playerId !== HOST_ID).map(state).sort().join(',')} | canRaise=${view.legal.canRaise} short=${view.legal.minRaiseTo > view.legal.maxRaiseTo}`;
};

const NAMES = generatePersonas(5, { excludeNames: ['나'] }).map(({ name }) => name);
// The host's first decision in the lobby's cash game, which it folds, and its next one, as the fault
// journey of test/lobby-engine-fault.test.js meets them (its journeyViews with `policySeed`).
export function policyDecisions(button, seed) {
  const rng = mulberry32(seed), { pick } = policySeats({ seed, stream: `catalogue:${seed}:${button}` });
  let state = createGame({ aiCount: 5, startStack: 5000, blinds0: [25, 50], levelEvery: null, names: NAMES, mode: 'cash-training', startStackBb: 100,
    handLimit: 20, showdownPolicy: 'open', replayReveal: 'all', hints: 'off', dealBias: 'strong', hostName: '나', button });
  const untilHost = () => {
    for (;;) {
      const toAct = state.hand ? legalFor(state).toAct : null;
      if (toAct === HOST_ID) return viewFor(state, HOST_ID);
      if (!toAct) { ({ state } = startHand(state, { rng })); continue; }
      const { action, amount } = pick(state);
      ({ state } = applyAction(state, toAct, action, amount));
    }
  };
  const fold = untilHost();
  ({ state } = applyAction(state, HOST_ID, 'fold'));
  return [fold, untilHost()];
}

// The same two decisions of the host's in the lobby's cash game, with the AI seats played as the loop plays them
// (`policyGame`, `loopChoice`, the policy seed from `stream`): the decisions test/table-display-contract.test.js
// meets on its page.
export function loopDecisions(button, seed, sessionToken, stream = `catalogue:${seed}:${button}`) {
  const rng = mulberry32(seed), { archetypes } = policySeats({ seed, stream });
  let { state, players } = policyGame(createGame({ aiCount: 5, startStack: 5000, blinds0: [25, 50], levelEvery: null, names: NAMES, mode: 'cash-training', startStackBb: 100,
    handLimit: 20, showdownPolicy: 'open', replayReveal: 'all', hints: 'off', dealBias: 'strong', hostName: '나', button }), { stream, sessionToken, archetypes });
  const untilHost = () => {
    for (;;) {
      const toAct = state.hand ? legalFor(state).toAct : null;
      if (toAct === HOST_ID) return viewFor(state, HOST_ID);
      if (!toAct) { ({ state } = startHand(state, { rng })); continue; }
      const { action, amount, policyMeta } = loopChoice(state, players);
      ({ state } = applyAction(state, toAct, action, amount, { policyMeta }));
    }
  };
  const fold = untilHost();
  ({ state } = applyAction(state, HOST_ID, 'fold'));
  return [fold, untilHost()];
}

// The shapes of the decisions `loopDecisions` meets, the button on each seat for each seed up to `seeds`, and the
// runs `[button, seed]` that first met one: the decisions the table meets in the lobby's cash game, as the loop
// plays it with `sessionToken`.
export function sweepLoop(seeds, sessionToken) {
  const met = new Set(), runs = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    for (let button = 0; button < 6; button += 1) {
      const before = met.size;
      for (const shape of loopDecisions(button, seed, sessionToken).map(tableShape)) met.add(shape);
      if (met.size > before) runs.push([button, seed]);
    }
  }
  return { runs, shapes: [...met].sort() };
}

// The runs `[button, seed]`, the button on each seat for each seed up to `seeds`, that first met a shape on
// the fold's decision or on the next one, and the shapes: marked f where a fold's decision has it and n where
// a next one does.
export function sweepPolicy(seeds) {
  const met = { f: new Set(), n: new Set() }, runs = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    for (let button = 0; button < 6; button += 1) {
      const before = met.f.size + met.n.size;
      const [fold, next] = policyDecisions(button, seed);
      met.f.add(tableShape(fold)); met.n.add(tableShape(next));
      if (met.f.size + met.n.size > before) runs.push([button, seed]);
    }
  }
  const shapes = [...new Set([...met.f, ...met.n])].sort().map((shape) => [['f', 'n'].filter((mark) => met[mark].has(shape)).join(''), shape]);
  return { runs, shapes };
}
export const SWEPT_SEEDS = 1000;
export const POLICY_RUNS = [[0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [3, 2], [4, 2], [5, 2], [0, 3], [3, 4], [1, 5], [2, 5], [3, 5], [3, 7], [2, 8], [4, 8], [0, 10], [5, 10], [0, 11], [2, 12], [3, 12], [4, 12], [5, 12], [3, 13], [0, 16], [3, 17], [4, 17], [4, 18], [1, 22], [5, 23], [2, 36], [4, 37], [4, 46], [3, 47], [3, 48], [4, 52], [0, 60], [4, 60], [2, 76], [2, 79], [5, 79], [5, 106], [2, 113], [3, 113], [4, 113], [5, 126], [3, 136], [4, 163], [5, 169], [0, 171], [3, 188], [4, 241], [2, 244], [4, 311], [0, 371], [3, 410], [2, 419], [5, 851], [5, 900]];
export const POLICY_SHAPES = [
  ["fn", "BB | all-in,below-max,below-max,folded,folded | canRaise=false short=true"],
  ["fn", "BB | bb,bb,bb,folded,folded | canRaise=true short=false"],
  ["fn", "BB | bb,bb,folded,folded,folded | canRaise=true short=false"],
  ["fn", "BB | bb,folded,folded,folded,folded | canRaise=true short=false"],
  ["fn", "BB | bb,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "BB | below-max,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "BB | folded,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "BB | folded,folded,folded,max,max | canRaise=true short=false"],
  ["fn", "BB | folded,folded,max,max,max | canRaise=true short=false"],
  ["n", "BB | folded,max,max,max,max | canRaise=true short=false"],
  ["f", "SB | bb,bb,bb,bb,folded | canRaise=true short=false"],
  ["fn", "SB | bb,bb,bb,folded,folded | canRaise=true short=false"],
  ["fn", "SB | bb,bb,folded,folded,folded | canRaise=true short=false"],
  ["fn", "SB | bb,below-max,folded,folded,max | canRaise=true short=false"],
  ["fn", "SB | bb,folded,folded,folded,folded | canRaise=true short=false"],
  ["fn", "SB | bb,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "SB | bb,folded,folded,max,max | canRaise=true short=false"],
  ["fn", "SB | bb,folded,max,max,max | canRaise=true short=false"],
  ["fn", "none | 0,0,0,bb,sb | canRaise=true short=false"],
  ["fn", "none | 0,0,bb,bb,sb | canRaise=true short=false"],
  ["fn", "none | 0,0,bb,folded,sb | canRaise=true short=false"],
  ["fn", "none | 0,0,bb,max,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,bb,bb,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,bb,folded,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,below-max,max,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,folded,folded,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,folded,max,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,max,max,sb | canRaise=true short=false"],
  ["n", "none | all-in,bb,below-max,below-max,sb | canRaise=false short=true"],
  ["fn", "none | bb,bb,bb,folded,sb | canRaise=true short=false"],
  ["fn", "none | bb,bb,folded,folded,sb | canRaise=true short=false"],
  ["fn", "none | bb,below-max,folded,max,sb | canRaise=true short=false"],
  ["fn", "none | bb,folded,folded,folded,sb | canRaise=true short=false"],
  ["fn", "none | bb,folded,folded,max,sb | canRaise=true short=false"],
  ["fn", "none | bb,folded,max,max,sb | canRaise=true short=false"],
];
