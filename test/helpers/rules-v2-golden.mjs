#!/usr/bin/env node
// Issue 406: games without an ante keep the v2 rules byte-for-byte. The golden file
// holds every game's starting state as main@dbc64e0's createGame made it (an "old
// game" to resume) and the sha256 of each engine step, view and hand record, plus
// what the record readers (replay projection, replay steps, solver prefix, export)
// made of each record, all computed with main's own modules.
//
//   node test/helpers/rules-v2-golden.mjs --root <code root> --out <golden.json>
//
// The test replays the same seeded play from the stored states with the current code
// and compares the hashes; it also starts fresh games with the current createGame and
// requires the same hand records.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function load(root, rel) {
  return import(pathToFileURL(path.join(root, rel)).href);
}

const PEOPLE = [
  { playerId: 'h1', name: 'Guest one', participantId: 'part-1' },
  { playerId: 'h2', name: 'Guest two', participantId: 'part-2' },
];

// Every config the golden covers. createGame gets a fixed button (and seat order with
// participants) so the only random field left is the session token.
export function goldenConfigs() {
  const configs = [];
  for (let seats = 2; seats <= 9; seats += 1) {
    configs.push({ id: `cash-${seats}`, hands: 14, game: { aiCount: seats - 1, mode: 'cash-training', startStackBb: 100, handLimit: 40, levelEvery: null, button: 0 } });
    configs.push({ id: `tour-${seats}`, hands: 24, stacks: true, deepHost: true, game: { aiCount: seats - 1, mode: 'tournament', levelEvery: 3, button: seats - 1 } });
  }
  configs.push({ id: 'tour-timed-6', hands: 16, stacks: true, deepHost: true, timed: true, game: { aiCount: 5, levelMinutes: 2, button: 2 } });
  configs.push({ id: 'tour-multi-5', hands: 16, stacks: true, game: { aiCount: 2, participants: PEOPLE, seatOrder: ['p1', 'user', 'h1', 'p2', 'h2'], levelEvery: 4, button: 1, showdownPolicy: 'open', replayReveal: 'all' } });
  configs.push({ id: 'tour-default-9', hands: 12, deepHost: true, game: { aiCount: 8, button: 4 } });
  return configs;
}

// Seeded play from a given starting state. `observe(kind, value)` sees every engine
// output in order; the hashes are the comparison, the records feed the readers.
export async function playGame(root, config, initial, observe) {
  const { startHand, applyAction, legalFor } = await load(root, 'engine/hand.js');
  const { viewFor, spectatorView, turnSummary } = await load(root, 'engine/views.js');
  const rng = mulberry32(parseInt(sha(`play:${config.id}`).slice(0, 8), 16));
  const pick = (items) => items[Math.floor(rng() * items.length)];
  let state = structuredClone(initial);
  const records = [];
  for (let hand = 0; hand < config.hands && !state.gameOver; hand += 1) {
    const started = startHand(state, { rng, ...(config.timed ? { playMs: hand * 37_000 } : {}) });
    state = started.state;
    observe('start', { state, events: started.events });
    if (state.gameOver) break;
    let steps = 0;
    while (state.hand && !legalFor(state).handOver && steps < 300) {
      const legal = legalFor(state);
      observe('legal', legal);
      observe('view', { user: viewFor(state, 'user'), spectator: spectatorView(state) });
      const summary = turnSummary(state, legal.toAct);
      observe('summary', summary);
      const roll = rng();
      let action;
      let amount;
      if (legal.canRaise && roll < 0.24) {
        const bb = state.hand?.blinds?.[1] ?? 50;
        const target = pick([legal.minRaiseTo, Math.round(2.5 * bb), Math.round(3 * (legal.callAmount + bb)), legal.maxRaiseTo]);
        action = 'raise';
        amount = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, target));
        if (legal.minRaiseTo > legal.maxRaiseTo) amount = legal.maxRaiseTo;
      } else if (legal.canCheck) action = roll < 0.9 ? 'check' : 'fold';
      else action = roll < 0.6 ? 'call' : 'fold';
      if (action === 'fold' && legal.canCheck) action = 'check';
      const applied = applyAction(state, legal.toAct, action, amount);
      state = applied.state;
      observe('action', { state, events: applied.events });
      steps += 1;
    }
    if (state.lastHand) records.push(structuredClone(state.lastHand));
  }
  observe('end', { state, view: viewFor(state, 'user') });
  return { state, records };
}

// What every record reader makes of one hand record.
export async function readRecord(root, record) {
  const out = {};
  const attempt = (key, fn) => {
    try { out[key] = sha(fn()); } catch (error) { out[key] = `error:${error.code ?? error.message}`; }
  };
  const { redactRecord } = await load(root, 'engine/views.js');
  const { replayRecord } = await load(root, 'shared/hand-replay.js');
  const { buildReplaySteps } = await load(root, 'server/public/replay-model.js');
  const { replayPrefix } = await load(root, 'training/solver/from-replay.js');
  const { normalizeHand } = await load(root, 'export/hand-normalizer.js');
  const { validateCanonicalHand } = await load(root, 'export/contracts.js');
  const { renderPokerStars } = await load(root, 'export/pokerstars.js');
  attempt('record', () => record);
  attempt('redact', () => redactRecord(record, 'user'));
  for (const reveal of ['all', 'showdown']) {
    attempt(`replay:${reveal}`, () => replayRecord(record, { reveal }));
    attempt(`steps:${reveal}`, () => buildReplaySteps(replayRecord(record, { reveal })));
  }
  const replay = replayRecord(record, { reveal: 'showdown' });
  for (const decision of record.decisions ?? []) {
    if (decision.actorId !== 'user') continue;
    attempt(`prefix:${decision.decisionId}`, () => replayPrefix(replay, decision.decisionId));
  }
  attempt('export', () => {
    const hand = normalizeHand(record);
    return { verdict: validateCanonicalHand(hand), text: renderPokerStars({ hands: [hand] }) };
  });
  return out;
}

export function initialState(createGame, config) {
  const rng = mulberry32(parseInt(sha(`stacks:${config.id}`).slice(0, 8), 16));
  const state = createGame(config.game);
  if (config.stacks) {
    for (const seat of state.seats) seat.stack = [150, 300, 600, 1000, 2500, 5000, 8000][Math.floor(rng() * 7)];
  }
  // A deep host keeps the tournament running long enough to see busts and side pots.
  if (config.deepHost) state.seats.find((seat) => seat.playerId === 'user').stack = 40_000;
  return state;
}

export async function buildGolden(root) {
  const { createGame } = await load(root, 'engine/hand.js');
  const games = [];
  for (const config of goldenConfigs()) {
    const initial = initialState(createGame, config);
    const steps = [];
    const { records } = await playGame(root, config, initial, (kind, value) => steps.push(`${kind}:${sha(value)}`));
    const readers = [];
    for (const record of records) readers.push(await readRecord(root, record));
    games.push({ id: config.id, initial, steps, records: records.map((record) => sha(record)), readers });
  }
  return { version: 1, builtWith: 'main@dbc64e0', games };
}

// A bare `node --test` runs the helpers too, with no arguments: there is nothing to build then.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href
  && (process.argv.length > 2 || !process.env.NODE_TEST_CONTEXT)) {
  const args = process.argv.slice(2);
  const root = args[args.indexOf('--root') + 1];
  const out = args[args.indexOf('--out') + 1];
  if (!root || !out || args.indexOf('--root') < 0 || args.indexOf('--out') < 0) {
    console.error('usage: rules-v2-golden.mjs --root <code root> --out <golden.json>');
    process.exit(2);
  }
  const golden = await buildGolden(path.resolve(root));
  fs.writeFileSync(out, `${JSON.stringify(golden)}\n`);
  console.log(`${golden.games.length} games, ${golden.games.reduce((n, g) => n + g.steps.length, 0)} steps, ${golden.games.reduce((n, g) => n + g.records.length, 0)} records`);
}
