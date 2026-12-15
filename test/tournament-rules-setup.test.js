import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliModeDefaults, normalizeSetup, setupToArgs } from '../shared/game-setup.js';
import { assertNewGameRules, engineInitFlags, initArgText, parseGameLoopArgs, standaloneBootstrapArgs } from '../tools/game-loop.js';

// Issue 406: the ante and payout settings, from the lobby setup through the game loop
// to the engine CLI, are validated before anything is moved or stopped.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_CLI = path.join(ROOT, 'engine/cli.js');
const GAME_LOOP = path.join(ROOT, 'tools/game-loop.js');

function run(file, args) {
  try {
    const stdout = execFileSync(process.execPath, [file, ...args], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout };
  } catch (error) {
    return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}
const lastJson = (stdout) => JSON.parse(stdout.trim().split('\n').at(-1));
const setupField = (fn) => { try { fn(); } catch (error) { return `${error.code}:${error.field}`; } return 'ok'; };
const tree = (dir) => fs.readdirSync(dir, { recursive: true }).sort();

test('C2/C8: the lobby setup takes the three keys only for tournaments and checks payouts on the resolved seats', () => {
  const plain = normalizeSetup({});
  for (const key of ['ante', 'anteBbPercent', 'payouts']) assert.equal(Object.hasOwn(plain, key), false, key);
  const t = (extra) => normalizeSetup({ mode: 'tournament', ...extra });
  assert.equal(t({ ante: 'bb', anteBbPercent: 50 }).ante, 'bb');
  assert.equal(normalizeSetup({ ante: 'off' }).ante, 'off');
  assert.equal(setupField(() => t({ anteBbPercent: 50 })), 'INVALID_SETUP:anteBbPercent');
  assert.equal(setupField(() => t({ ante: 'bb', anteBbPercent: 9 })), 'INVALID_SETUP:anteBbPercent');
  assert.equal(setupField(() => t({ ante: 'bb', anteBbPercent: 101 })), 'INVALID_SETUP:anteBbPercent');
  assert.equal(setupField(() => t({ ante: 'bb', anteBbPercent: 50.5 })), 'INVALID_SETUP:anteBbPercent');
  // The lobby takes a preset id or a share list, not a stored structure.
  assert.equal(setupField(() => t({ payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] } })), 'INVALID_SETUP:payouts');
  assert.equal(setupField(() => t({ ante: 'classic' })), 'INVALID_SETUP:ante');
  assert.equal(setupField(() => normalizeSetup({ ante: 'bb' })), 'INVALID_SETUP:ante');
  assert.equal(setupField(() => normalizeSetup({ payouts: 'sng-50-30-20' })), 'INVALID_SETUP:payouts');
  assert.equal(setupField(() => t({ aiCount: 1, payouts: 'sng-50-30-20' })), 'INVALID_SETUP:payouts');
  assert.equal(setupField(() => t({ payouts: [5000, 3000, 1000] })), 'INVALID_SETUP:payouts');
  assert.equal(setupField(() => t({ payouts: 'mtt-ft-9' })), 'INVALID_SETUP:payouts');
  // A room of nine, as the lobby sends it (totalSeats, no aiCount).
  assert.equal(t({ totalSeats: 9, payouts: 'mtt-ft-9' }).aiCount, 8);
  const participants = [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }, { playerId: 'h2', participantId: 'pb', name: 'Bob' }];
  assert.equal(t({ totalSeats: 9, participants, hostName: 'Host', payouts: 'mtt-ft-9' }).aiCount, 6);
  const args = setupToArgs({ mode: 'tournament', ante: 'bb', anteBbPercent: 25, payouts: [6000, 4000] }, '/store');
  assert.deepEqual([args.ante, args.anteBbPercent, args.payouts], ['bb', 25, [6000, 4000]]);
  // An ante game's small blind is at most half its big blind; other games keep any
  // ordered pair.
  assert.equal(setupField(() => t({ ante: 'bb', blinds: '30/50' })), 'INVALID_SETUP:blinds');
  assert.equal(setupField(() => t({ ante: 'bb', blinds: '50/50' })), 'INVALID_SETUP:blinds');
  assert.equal(t({ ante: 'bb', blinds: '25/50' }).blinds, '25/50');
  assert.equal(t({ blinds: '30/50' }).blinds, '30/50');
  // Both ends of the share are choices the lobby offers.
  for (const percent of [10, 100]) assert.equal(t({ ante: 'bb', anteBbPercent: percent }).anteBbPercent, percent);
  // A setup keeps its own payout list: the caller's array changing later changes nothing.
  const shares = [6000, 4000];
  const accepted = t({ payouts: shares });
  shares[0] = 5000;
  assert.deepEqual(accepted.payouts, [6000, 4000]);
});

test('C6: a new game refuses a chip total past a safe integer over every resolved seat; a saved setup still reads', () => {
  const participants = [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }, { playerId: 'h2', participantId: 'pb', name: 'Bob' }];
  // A nine-seat room with two participants, as an older version saved it: reading it
  // back for a resume keeps its pace and turn timer (nothing new is checked on read).
  const saved = { mode: 'tournament', totalSeats: 9, participants, hostName: 'Host', stack: 1100000000000000, pace: 'normal', actionTimeoutSec: 60 };
  const read = normalizeSetup(saved);
  assert.deepEqual([read.aiCount, read.pace, read.actionTimeoutSec], [6, 'normal', 60]);
  // Starting a game counts every seat, before anything is locked or stopped.
  const limit = Math.floor(Number.MAX_SAFE_INTEGER / 9);
  const start = (stack) => assertNewGameRules(setupToArgs(normalizeSetup({ ...saved, stack }), '/store'));
  assert.throws(() => start(limit + 1), { code: 'USAGE' });
  start(limit);
  assert.throws(() => assertNewGameRules({ ai: 2, stack: Math.floor(Number.MAX_SAFE_INTEGER / 3) + 1, payouts: 'sng-50-30-20' }), { code: 'USAGE' });
  assert.throws(() => assertNewGameRules({ ai: 2, mode: 'cash-training', stackBb: Math.floor(Number.MAX_SAFE_INTEGER / 150) + 1, blinds: '25/50' }), { code: 'USAGE' });
  assertNewGameRules({ ai: 2, mode: 'cash-training', stackBb: Math.floor(Number.MAX_SAFE_INTEGER / 150), blinds: '25/50' });
});

test('C4: the game loop parses, forwards and checks the options before it starts anything', () => {
  // A share is read as init reads it: a safe integer, never rounded and never infinite.
  for (const shares of [`${'9'.repeat(309)},1`, '9007199254740993,1', '10000,0']) {
    assert.throws(() => parseGameLoopArgs(['--ai', '2', '--payouts', shares]), { code: 'USAGE' }, shares.slice(0, 20));
  }
  const parsed = parseGameLoopArgs(['--ai', '2', '--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '5000,3000,2000']);
  assert.deepEqual([parsed.ante, parsed.anteBbPercent, parsed.payouts], ['bb', 50, [5000, 3000, 2000]]);
  const flags = engineInitFlags(parsed);
  assert.deepEqual(flags.slice(flags.indexOf('--ante')), ['--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '5000,3000,2000']);
  assert.deepEqual(engineInitFlags({ ante: 'off', payouts: 'sng-50-30-20' }), ['--payouts', 'sng-50-30-20']);
  for (const argv of [['--ante-bb-percent', '50'], ['--ante', 'ante'], ['--resume', '--ante', 'bb'], ['--resume', '--payouts', 'sng-50-30-20'],
    ['--mode', 'cash-training', '--payouts', 'sng-50-30-20'], ['--ante', 'bb', '--ante-bb-percent', '101'],
    // The command line names an ante only as `--ante bb`.
    ['--ante', 'off'], ['--mode', 'cash-training', '--ante', 'off'], ['--store-dir', '/s', '--ai', '1', '--ante', 'off']]) {
    assert.throws(() => parseGameLoopArgs(argv), { code: 'USAGE' }, argv.join(' '));
  }
  for (const percent of ['10', '100']) {
    assert.equal(parseGameLoopArgs(['--ai', '2', '--ante', 'bb', '--ante-bb-percent', percent]).anteBbPercent, Number(percent));
  }
  // Without a mode, a tournament-only option keeps the tournament (as --stack does).
  assert.equal(cliModeDefaults({ storeDir: '/s', ante: 'bb' }).mode, undefined);
  assert.equal(cliModeDefaults({ storeDir: '/s', payouts: 'sng-50-30-20' }).mode, undefined);
  assert.equal(cliModeDefaults({ storeDir: '/s', ante: 'off' }).mode, 'cash-training');
  assert.throws(() => assertNewGameRules({ ai: 1, payouts: 'sng-50-30-20' }), { code: 'USAGE' });
  assert.throws(() => assertNewGameRules({ ai: 2, mode: 'cash-training', ante: 'bb' }), { code: 'USAGE' });
  assertNewGameRules({ ai: 2, payouts: 'sng-50-30-20', ante: 'bb', anteBbPercent: 10 });
  assertNewGameRules({ ai: 1 });
  // A direct caller (bootstrap, the app's launcher) gets the parser's dependency checks and
  // the engine's mode checks too, each naming the setup key it refuses.
  const field = (args) => { try { assertNewGameRules(args); } catch (error) { return `${error.code}:${error.field}`; } return 'ok'; };
  assert.equal(field({ ai: 2, anteBbPercent: 50 }), 'USAGE:anteBbPercent');
  assert.equal(field({ ai: 2, ante: 'off', anteBbPercent: 50 }), 'USAGE:anteBbPercent');
  assert.equal(field({ ai: 2, ante: 'bb', hands: 20 }), 'USAGE:mode');
  assert.equal(field({ ai: 2, stackBb: 40 }), 'USAGE:mode');
  assert.equal(field({ ai: 2, mode: 'cash-training', levelMinutes: 2 }), 'USAGE:mode');
  assert.equal(field({ ai: 2, mode: 'cash-training', levelEvery: 4 }), 'USAGE:mode');
  assert.equal(field({ ai: 2, stack: Math.floor(Number.MAX_SAFE_INTEGER / 3) + 1 }), 'USAGE:stack');
  assert.equal(field({ ai: 2, ante: 'bb', anteBbPercent: 5 }), 'USAGE:anteBbPercent');
  assert.equal(field({ ai: 1, payouts: 'sng-50-30-20' }), 'USAGE:payouts');
  // A padded number init reads the same is written without its zeros, so it cannot make
  // an argument too long to start init with: what passes here is what init is started with.
  const pad = '0'.repeat(1_048_576);
  assert.equal(field({ ai: pad + '1', payouts: pad + '6000,' + pad + '4000' }), 'ok');
  assert.equal(field({ ai: 2, ante: 'bb', anteBbPercent: pad + '50', stack: pad + '5000', blinds: pad + '25/' + pad + '50', levelEvery: pad + '8' }), 'ok');
  assert.deepEqual(engineInitFlags({ stack: pad + '5000', levelEvery: pad + '8', levelMinutes: pad + '2', blinds: pad + '25/' + pad + '50', stackBb: pad + '100',
    hands: pad + '20', ante: 'bb', anteBbPercent: pad + '50', payouts: pad + '6000,' + pad + '4000' }), [
    '--stack', '5000', '--level-every', '8', '--level-minutes', '2', '--blinds', '25/50', '--stack-bb', '100', '--hands', '20',
    '--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '6000,4000']);
  assert.deepEqual(['0', '-007', '00', '0/050', '0,0'].map(initArgText), ['0', '-7', '0', '0/50', '0,0']);
  // Text that is not a number init reads is left for init to refuse: a preset id with
  // padded digits is not made into another id, and a long word is still refused.
  assert.equal(initArgText('sng-050-30-20'), 'sng-050-30-20');
  assert.equal(field({ ai: 2, payouts: 'sng-050-30-20' }), 'USAGE:payouts');
  assert.equal(field({ ai: 2, mode: 'x'.repeat(1_048_576) }), 'USAGE:mode');
  // The values a direct caller passes are checked as the engine CLI reads the flags the
  // launcher writes from them (an unknown mode, an object for the payouts, a fraction).
  assert.equal(field({ ai: 1, mode: 'tour', payouts: [6000, 4000] }), 'USAGE:mode');
  assert.equal(field({ ai: 2, mode: null }), 'USAGE:mode');
  assert.equal(field({ ai: 2, ante: 'classic' }), 'USAGE:ante');
  assert.equal(field({ ai: 1, payouts: { presetId: 'custom', shares: [6000, 4000] } }), 'USAGE:payouts');
  assert.equal(field({ ai: 1, payouts: [] }), 'USAGE:payouts');
  assert.equal(field({ ai: 1, payouts: [6000.5, 3999.5] }), 'USAGE:payouts');
  assert.equal(field({ ai: 1, stack: 1.5, ante: 'bb' }), 'USAGE:stack');
  assert.equal(field({ ai: 1, stack: 0 }), 'USAGE:stack');
  assert.equal(field({ ai: 2, ante: 'bb', anteBbPercent: null }), 'USAGE:anteBbPercent');
  assert.equal(field({ ai: 2, ante: 'bb', anteBbPercent: '--50' }), 'USAGE:anteBbPercent');
  // A count init reads as eight AI seats counts eight seats here too.
  assert.equal(field({ ai: '8', stack: 1100000000000000 }), 'USAGE:stack');
  assert.equal(field({ ai: 8, stack: 1000000000000000 }), 'ok');
  assert.equal(field({ ai: undefined }), 'USAGE:aiCount');
  assert.equal(field({ ai: 9 }), 'USAGE:aiCount');
  assert.equal(field({ ai: 0 }), 'USAGE:aiCount');
  assert.equal(field({ ai: 0, participants: [{ playerId: 'h1', name: 'Ann', participantId: 'pa' }] }), 'ok');
  assert.equal(field({ ai: 2, blinds: '50' }), 'USAGE:blinds');
  // A value whose text would mean another value is refused before it is serialized: a
  // nested share list, a list naming a preset, a bare number, a list for a single value.
  for (const [setup, want] of [[{ ai: 1, payouts: [[6000, 4000]] }, 'payouts'], [{ ai: 2, payouts: ['sng-50-30-20'] }, 'payouts'],
    [{ ai: 1, payouts: 10000 }, 'payouts'], [{ ai: 1, payouts: null }, 'payouts'], [{ ai: 1, stack: [5000] }, 'stack'],
    [{ ai: [2] }, 'aiCount'], [{ ai: null }, 'aiCount'], [{ ai: 2, mode: ['tournament'] }, 'mode'], [{ ai: 2, blinds: [25, 50] }, 'blinds'],
    [{ ai: 2, ante: 'bb', anteBbPercent: [50] }, 'anteBbPercent'], [{ ai: 2, levelMinutes: { m: 2 } }, 'levelMinutes'],
    // One element of the wrong kind is enough.
    [{ ai: 1, payouts: [6000, [4000]] }, 'payouts'], [{ ai: 1, payouts: [6000, '4000'] }, 'payouts'],
    // A digit string longer than a safe integer reads as Infinity or an unsafe number.
    [{ ai: 2, ante: 'bb', blinds: `25/${'9'.repeat(309)}` }, 'blinds'], [{ ai: 2, ante: 'bb', levelEvery: '9'.repeat(309) }, 'levelEvery'],
    [{ ai: 2, levelEvery: '9'.repeat(30) }, 'levelEvery'], [{ ai: 2, blinds: `${'9'.repeat(17)}/${'9'.repeat(18)}` }, 'blinds'],
    // A zero blind, and an ante game whose small blind is more than half its big blind.
    [{ ai: 2, blinds: '25/0' }, 'blinds'], [{ ai: 2, ante: 'bb', blinds: '200/50' }, 'blinds'], [{ ai: 2, ante: 'bb', blinds: '50/50' }, 'blinds'],
    [{ ai: 2, ante: 'bb', blinds: '26/50' }, 'blinds']]) {
    assert.equal(field(setup), `USAGE:${want}`, JSON.stringify(setup));
  }
  assert.equal(field({ ai: 2, payouts: [6000, 4000] }), 'ok');
  assert.equal(field({ ai: 2, ante: 'bb', blinds: '25/50' }), 'ok');
  assert.equal(field({ ai: 2, blinds: '30/50' }), 'ok');
  assert.equal(field({ ai: 2, payouts: '6000,4000' }), 'ok');
  assert.equal(field({ ai: 1, mode: 'cash-training', stackBb: 1.5 }), 'USAGE:stack');
  assert.equal(field({ ai: 1, mode: 'tournament', payouts: [6000, 4000], stack: 1 }), 'ok');
  assert.equal(field({ ai: 1, payouts: 'winner-take-all', ante: 'off' }), 'ok');
  assert.equal(field({ ai: 2, mode: 'cash-training', hands: 20, stackBb: 40 }), 'ok');
  assert.equal(field({ ai: 2, levelMinutes: 2, ante: 'bb', anteBbPercent: 10 }), 'ok');
  // Every setup the lobby can save forwards arguments these checks accept.
  for (const setup of [{}, { mode: 'tournament' }, { mode: 'cash-training', stackBb: 40, hands: 50 },
    { mode: 'tournament', aiCount: 8, ante: 'bb', anteBbPercent: 50, payouts: 'mtt-ft-9' }]) {
    assert.equal(field(setupToArgs(normalizeSetup(setup), '/store')), 'ok', JSON.stringify(setup));
  }
});

test('C4b: the command line hands every tournament option to bootstrap', () => {
  const args = standaloneBootstrapArgs(parseGameLoopArgs(['--game-dir', '/g', '--ai', '2', '--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '6000,4000']));
  assert.deepEqual([args.ai, args.ante, args.anteBbPercent, args.payouts], [2, 'bb', 50, [6000, 4000]]);
  assert.equal(args.skipLock, false);
  const preset = standaloneBootstrapArgs(parseGameLoopArgs(['--store-dir', '/s', '--ai', '3', '--payouts', 'sng-50-30-20']), { prepared: true });
  assert.deepEqual([preset.payouts, preset.skipLock, preset.preinitialized], ['sng-50-30-20', true, { prepared: true }]);
});

test('C3: the engine CLI refuses bad values before it archives the current game, and stores good ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-cli-'));
  try {
    assert.equal(run(ENGINE_CLI, ['init', '--ai', '2', '--game-dir', dir]).status, 0);
    const before = fs.readFileSync(path.join(dir, 'state.json'));
    const files = tree(dir);
    // C6: one chip past the safe total over the seats (two here) is refused as well.
    const over = String(Math.floor(Number.MAX_SAFE_INTEGER / 2) + 1);
    for (const extra of [['--payouts', 'sng-50-30-20'], ['--ante-bb-percent', '50'], ['--ante', 'bb', '--ante-bb-percent', '5'],
      ['--mode', 'cash-training', '--ante', 'bb'], ['--payouts', '6000,3000,2000'], ['--stack', over],
      ['--mode', 'cash-training', '--stack', over]]) {
      const out = run(ENGINE_CLI, ['init', '--ai', '1', '--force', '--game-dir', dir, ...extra]);
      assert.equal(out.status, 2, extra.join(' '));
      assert.equal(lastJson(out.stdout).code, 'USAGE');
      assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
      assert.deepEqual(tree(dir), files);
    }
    const ok = run(ENGINE_CLI, ['init', '--ai', '2', '--force', '--game-dir', dir, '--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '5000,3000,2000']);
    assert.equal(ok.status, 0, ok.stdout);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(state.config.ante, { format: 'bb', bbPercent: 50 });
    assert.deepEqual(state.config.payouts, { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
    assert.equal(state.schemaVersion, 3);
    assert.deepEqual(state.placements, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C6: initGameDir itself refuses an unsafe chip total before it archives anything', async () => {
  const { initGameDir } = await import('../engine/game-archive.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-archive-'));
  try {
    assert.equal(run(ENGINE_CLI, ['init', '--ai', '2', '--game-dir', dir]).status, 0);
    const files = tree(dir);
    const before = fs.readFileSync(path.join(dir, 'state.json'));
    const startStack = Math.floor(Number.MAX_SAFE_INTEGER / 3) + 1;
    // An unsafe total, and a stack createGame refuses on its own (1.5 × 2 seats is the
    // safe integer 3), with an ante given or not.
    // An unknown mode with valid tournament rules, and invalid rules with a valid mode,
    // are refused before anything is archived too.
    for (const flags of [{ aiCount: 2, startStack }, { aiCount: 1, startStack: 1.5, ante: { format: 'bb' } },
      { aiCount: 1, startStack: 0 }, { aiCount: 1, startStack: -5 },
      { aiCount: 2, mode: 'tour', payouts: 'sng-50-30-20' }, { aiCount: 2, mode: 'tour', ante: { format: 'bb' }, payouts: [6000, 4000] },
      { aiCount: 2, mode: 'tournament', payouts: [6000, 3000, 1000, 0] }, { aiCount: 1, payouts: 'sng-50-30-20' },
      { aiCount: 2, mode: 'cash-training', payouts: 'sng-50-30-20' },
      // Every setting createGame refuses: a cash-only hand limit or both level clocks in a
      // tournament, an explicit null share or payout structure.
      { aiCount: 2, ante: { format: 'bb' }, handLimit: 20 }, { aiCount: 2, handLimit: 20, levelEvery: 8 },
      { aiCount: 2, levelEvery: 8, levelMinutes: 2 }, { aiCount: 2, levelEvery: 8, ante: { format: 'bb', bbPercent: null } },
      { aiCount: 2, levelEvery: 8, payouts: null }, { aiCount: 2, mode: 'cash-training', levelEvery: 8 },
      // A BB depth is a cash option; the starting blinds are two positive safe integers.
      { aiCount: 2, ante: { format: 'bb' }, startStackBb: 40 }, { aiCount: 2, startStackBb: 40 },
      { aiCount: 2, ante: { format: 'bb' }, blinds0: [25, 0] }, { aiCount: 2, blinds0: [25, Infinity] },
      { aiCount: 2, blinds0: [25] }, { aiCount: 2, blinds0: [25, 50, 100] }, { aiCount: 2, blinds0: 50 },
      { aiCount: 2, levelEvery: 1e30 }, { aiCount: 2, blinds0: [25, 50.5] },
      // An ante game's small blind is at most half its big blind.
      { aiCount: 2, ante: { format: 'bb' }, blinds0: [200, 50] }, { aiCount: 2, ante: { format: 'bb' }, blinds0: [50, 50] },
      // The AI count is checked before the persona draw that needs it.
      { aiCount: -1 }, { aiCount: 2.5 }]) {
      assert.throws(() => initGameDir(dir, { ...flags, force: true }), { code: 'BAD_CONFIG' }, JSON.stringify(flags));
      assert.deepEqual(tree(dir), files);
      assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
    }
    // The new game is built once: blinds given as a one-shot iterable are read once and
    // saved as they were given.
    initGameDir(dir, { aiCount: 2, force: true, blinds0: [25, 50].values() });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).config.blinds0, [25, 50]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C7: a forced standalone start with a bad payout or chip total fails before it touches the running game', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-loop-'));
  try {
    assert.equal(run(ENGINE_CLI, ['init', '--ai', '2', '--game-dir', dir]).status, 0);
    const files = tree(dir);
    const before = fs.readFileSync(path.join(dir, 'state.json'));
    for (const extra of [['--ai', '1', '--payouts', 'sng-50-30-20'], ['--ai', '1', '--ante-bb-percent', '50'],
      ['--ai', '8', '--stack', '1100000000000001', '--payouts', 'mtt-ft-9'],
      // --ante without a mode is a tournament, and --hands is cash-only: refused before the stop.
      ['--ai', '2', '--ante', 'bb', '--hands', '20']]) {
      const out = run(GAME_LOOP, ['--game-dir', dir, '--force', ...extra]);
      assert.equal(out.status, 2, extra.join(' ') + out.stdout + out.stderr);
      assert.deepEqual(tree(dir), files);
      assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C9: an app start over the room roster is refused before it is accepted when the chip total is unsafe', async (t) => {
  const { createSessionManager } = await import('../tools/session-manager.js');
  const { randomUUID } = await import('node:crypto');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-app-'));
  const unlocked = [];
  // A nine-seat room with two participants: the lobby's setup is normalized before the
  // room is read, and its six AI seats keep the total safe; the room's nine do not.
  const room = {
    load: () => ({ status: 'open', totalSeats: 9 }),
    lockForStart: () => ({ hostName: 'Host', actionTimeoutSec: 60,
      participants: [{ name: 'Ann', participantId: 'pa' }, { name: 'Bob', participantId: 'pb' }] }),
    unlock: (requestId) => unlocked.push(requestId),
    bind() {},
  };
  const manager = createSessionManager({ storeDir, room, resolver: async () => ({ player: null, upper: null, notices: [] }) });
  t.after(() => { manager.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  await manager.initialize();
  const snap = manager.snapshot();
  const body = {
    requestId: randomUUID(), expectedInstanceId: snap.instanceId, expectedAppRevision: snap.appRevision,
    expectedGameId: snap.gameId, expectedSelectionVersion: snap.selectionVersion, kind: 'start',
    // Safe over the six seats the lobby's setup has and the seven the setup reader counts
    // after the room is read (six AI seats and the host); not over the nine seats seated.
    setup: { mode: 'tournament', aiCount: 5, stack: 1100000000000000, ante: 'bb', payouts: 'sng-50-30-20' },
  };
  assert.throws(() => manager.command(body), { code: 'INVALID_SETUP', field: 'stack' });
  // Nothing was accepted: no journal row, the room unlocked, the app still idle.
  assert.deepEqual(unlocked, [body.requestId]);
  assert.deepEqual(fs.readdirSync(path.join(storeDir, '.app', 'commands')), []);
  assert.equal(manager.snapshot().appRevision, snap.appRevision);
});

test('C10: a loop bootstrap forwards the ante share and the payouts to engine init', async (t) => {
  const { createGameLoop } = await import('../tools/game-loop.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-boot-'));
  let initArgs = null;
  // The init call is captured and stopped there: nothing past it is started.
  const loop = createGameLoop({ gameDir: root, resolver: async () => ({ player: null, upper: null, notices: [] }), opts: {
    port: 0, waitMs: 0, opponentRuntime: 'policy', pace: 'instant', resultHoldSec: 0,
    onEngineInvoke: (args) => {
      if (args[0] !== 'init') return;
      initArgs = args;
      throw Object.assign(new Error('stopped at init'), { code: 'TEST_STOP' });
    },
  } });
  t.after(async () => { await loop.requestStop().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  // init receives the list that was checked: the caller changing its array while
  // bootstrap waits for the lock changes nothing.
  const shares = [5000, 3000, 2000];
  const started = loop.bootstrap({ ai: 2, ante: 'bb', anteBbPercent: 50, payouts: shares, opponentRuntime: 'policy' });
  shares[0] = 4000;
  shares.push(1000);
  await assert.rejects(started, { code: 'TEST_STOP' });
  const at = initArgs.indexOf('--ante');
  assert.deepEqual(initArgs.slice(at, at + 6), ['--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '5000,3000,2000']);
  assert.equal(fs.existsSync(path.join(root, 'state.json')), false);
  // Padded numbers reach init without their zeros, an old-rules game's blinds as well.
  const pad = '0'.repeat(1_048_576);
  await assert.rejects(loop.bootstrap({ ai: pad + '2', blinds: pad + '25/' + pad + '50', stack: pad + '5000', ante: 'bb', anteBbPercent: pad + '50',
    payouts: pad + '6000,' + pad + '4000', opponentRuntime: 'policy' }), { code: 'TEST_STOP' });
  assert.ok(initArgs.every((arg) => arg.length < 4096), 'every init argument is short');
  for (const [flag, value] of [['--ai', '2'], ['--blinds', '25/50'], ['--stack', '5000'], ['--ante-bb-percent', '50'], ['--payouts', '6000,4000']]) {
    assert.equal(initArgs[initArgs.indexOf(flag) + 1], value, flag);
  }
});

test('C11: a direct bootstrap with options it cannot forward is refused before it locks or starts anything', async (t) => {
  const { createGameLoop } = await import('../tools/game-loop.js');
  for (const args of [{ ai: 2, anteBbPercent: 50 }, { ai: 1, force: true, payouts: { presetId: 'custom', shares: [6000, 4000] } },
    { ai: 1, mode: 'tour', payouts: [6000, 4000] }, { ai: 1, stack: 1.5, ante: 'bb' },
    // A null share the engine reads as no number; a count init reads as eight seats.
    { ai: 2, force: true, ante: 'bb', anteBbPercent: null }, { ai: '8', force: true, stack: 1100000000000000 },
    { ai: 1, force: true, payouts: [[6000, 4000]] }, { ai: 1, force: true, payouts: [6000, [4000]] },
    // A number init would read as Infinity.
    { ai: 2, force: true, ante: 'bb', levelEvery: '9'.repeat(309) }, { ai: 2, force: true, ante: 'bb', blinds: `25/${'9'.repeat(309)}` },
    { ai: 2, force: true, blinds: '25/0' }, { ai: 2, force: true, ante: 'bb', blinds: '200/50' }]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-direct-'));
    const engineCalls = [];
    const loop = createGameLoop({ gameDir: root, resolver: async () => ({ player: null, upper: null, notices: [] }), opts: {
      port: 0, waitMs: 0, opponentRuntime: 'policy', pace: 'instant', resultHoldSec: 0,
      onEngineInvoke: (argv) => { engineCalls.push(argv[0]); },
    } });
    t.after(async () => { await loop.requestStop().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
    await assert.rejects(loop.bootstrap({ opponentRuntime: 'policy', ...args }), { code: 'USAGE' }, JSON.stringify(args));
    assert.deepEqual(engineCalls, [], JSON.stringify(args));
    // No lock, relay or game file was made.
    assert.deepEqual(fs.readdirSync(root), [], JSON.stringify(args));
  }
});

test('C12: a replacement accepted before the roster check existed leaves the recovered game parked', { timeout: process.platform === 'win32' ? 300000 : 60000 }, async (t) => {
  const { createSessionManager } = await import('../tools/session-manager.js');
  const { prepareSession, commitSession } = await import('../engine/session-catalog.js');
  const { initializePreparedSession } = await import('../tools/game-loop.js');
  const { sealPreparation } = await import('../tools/session-preparation.js');
  const { resolveSessionReference } = await import('../tools/reference-source.js');
  const { randomUUID } = await import('node:crypto');
  const resolver = async () => ({ player: null, upper: null, notices: [] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-recover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let manager = createSessionManager({ storeDir: root, resolver });
  await manager.initialize();
  manager.close();
  // The current game: committed, not yet played.
  const reservation = { gameId: randomUUID(), selectionVersion: 1 };
  const prepared = prepareSession(root, reservation);
  const initialized = await initializePreparedSession(prepared.stagingDir, { ai: 1, mode: 'cash-training', hands: 20, opponentRuntime: 'policy' });
  resolveSessionReference(prepared.stagingDir, { createNew: true });
  sealPreparation(prepared, initialized);
  commitSession(root, prepared);
  // A replacement the earlier app accepted over a nine-seat room with two participants:
  // its setup reads back (seven seats counted) but the nine seated pass the safe total.
  const setup = normalizeSetup({ mode: 'tournament', stack: 1100000000000000, hostName: 'Host', totalSeats: 9, actionTimeoutSec: 60,
    participants: [{ playerId: 'h1', name: 'Ann', participantId: 'pa' }, { playerId: 'h2', name: 'Bob', participantId: 'pb' }] });
  assert.equal(setup.aiCount, 6);
  const body = { requestId: randomUUID(), expectedInstanceId: 'earlier', expectedAppRevision: 0,
    expectedGameId: reservation.gameId, expectedSelectionVersion: reservation.selectionVersion, kind: 'replace-current', setup };
  const row = { ...body, payload: JSON.stringify(body), setup, roomLocked: false, status: 'accepted', acceptedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(root, '.app', 'commands', `${body.requestId}.json`), JSON.stringify(row));
  // The current game's own setup reads back with the earlier six-seat check; the room
  // now seats nine.
  fs.writeFileSync(path.join(prepared.sessionDir, '.app-setup.json'), JSON.stringify({ mode: 'tournament', aiCount: 5, stack: 1100000000000000 }));
  const unlocked = [];
  const room = {
    load: () => ({ status: 'open', totalSeats: 9 }),
    recover() {},
    lockForStart: () => ({ hostName: 'Host', actionTimeoutSec: 60,
      participants: [{ name: 'Ann', participantId: 'pa' }, { name: 'Bob', participantId: 'pb' }] }),
    unlock: (requestId) => unlocked.push(requestId),
    bind() {},
  };
  manager = createSessionManager({ storeDir: root, room, resolver });
  t.after(() => manager.close());
  await manager.initialize();
  const receipt = manager.receipt(body.requestId);
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.error, 'INVALID_SETUP');
  // The game the replacement would have ended is still the current one, parked.
  const snap = manager.snapshot();
  assert.equal(snap.gameId, reservation.gameId);
  assert.equal(snap.state, 'paused');
  assert.equal(JSON.parse(fs.readFileSync(path.join(prepared.sessionDir, 'state.json'), 'utf8')).sessionToken, initialized.sessionToken);
  // A restart or a replacement asked now over the same room is refused when it is asked,
  // before anything is accepted for it.
  for (const [kind, extra] of [['restart', {}], ['replace-current', { setup: { mode: 'tournament', aiCount: 5, stack: 1100000000000000 } }]]) {
    const now = manager.snapshot();
    assert.ok(now.allowedCommands.includes(kind), kind);
    const ask = { requestId: randomUUID(), expectedInstanceId: now.instanceId, expectedAppRevision: now.appRevision,
      expectedGameId: now.gameId, expectedSelectionVersion: now.selectionVersion, kind, ...extra };
    assert.throws(() => manager.command(ask), { code: 'INVALID_SETUP', field: 'stack' }, kind);
    assert.equal(unlocked.at(-1), ask.requestId, kind);
    assert.equal(fs.existsSync(path.join(root, '.app', 'commands', `${ask.requestId}.json`)), false, kind);
    assert.equal(manager.snapshot().appRevision, now.appRevision, kind);
  }
  // A restart the earlier app accepted to abort a game it could not recover is checked
  // before that game is ended for it.
  const parked = manager.snapshot();
  await manager.close();
  const stateBefore = fs.readFileSync(path.join(prepared.sessionDir, 'state.json'));
  const abortBody = { requestId: randomUUID(), expectedInstanceId: 'earlier', expectedAppRevision: 0,
    expectedGameId: parked.gameId, expectedSelectionVersion: parked.selectionVersion, kind: 'restart' };
  const abortRow = { ...abortBody, payload: JSON.stringify(abortBody), setup, roomLocked: false, status: 'accepted', acceptedAt: new Date().toISOString(),
    recovery: { kind: 'abort-unrecoverable', mode: 'abort', gameId: parked.gameId, selectionVersion: parked.selectionVersion, gameEpoch: parked.gameEpoch, reason: 'BAD_PLAYER_RECOVERY' } };
  fs.writeFileSync(path.join(root, '.app', 'commands', `${abortBody.requestId}.json`), JSON.stringify(abortRow));
  const second = createSessionManager({ storeDir: root, room, resolver });
  t.after(() => second.close());
  await second.initialize();
  assert.deepEqual([second.receipt(abortBody.requestId).status, second.receipt(abortBody.requestId).error], ['failed', 'INVALID_SETUP']);
  assert.equal(second.snapshot().gameId, reservation.gameId);
  assert.deepEqual(fs.readFileSync(path.join(prepared.sessionDir, 'state.json')), stateBefore);
});

test('C13: the store launcher starts the settings it checked, whatever its caller does with the object meanwhile', { timeout: process.platform === 'win32' ? 120000 : 30000 }, async (t) => {
  const { prepareGameSession } = await import('../tools/game-loop.js');
  const { resolveCurrentSession } = await import('../engine/session-catalog.js');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-store-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  // The AI count zero-padded past a process argument's limit: it reaches init as 2.
  const args = { storeDir: store, ai: '0'.repeat(1_048_576) + '2', port: 0, opponentRuntime: 'policy', ante: 'bb', anteBbPercent: 50, payouts: [5000, 3000, 2000] };
  const preparing = prepareGameSession(args, { resolver: async () => ({ player: null, upper: null, notices: [] }) });
  // The caller reuses its object and its list while the launcher waits.
  args.ante = 'off';
  delete args.anteBbPercent;
  args.payouts.splice(0, 3, 10000);
  const { loop } = await preparing;
  t.after(() => loop.requestStop().catch(() => {}));
  const state = JSON.parse(fs.readFileSync(path.join(resolveCurrentSession(store).sessionDir, 'state.json'), 'utf8'));
  assert.deepEqual(state.config.ante, { format: 'bb', bbPercent: 50 });
  assert.deepEqual(state.config.payouts, { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  assert.equal(state.seats.length, 3);
});

test('C14: the store launcher seats the roster it checked the payouts on, whatever its caller does with the list meanwhile', { timeout: process.platform === 'win32' ? 120000 : 30000 }, async (t) => {
  const { prepareGameSession } = await import('../tools/game-loop.js');
  const { resolveCurrentSession } = await import('../engine/session-catalog.js');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-roster-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  // One AI and one guest: three seats, which a three-place structure needs.
  const participants = [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }];
  const args = { storeDir: store, ai: 1, port: 0, opponentRuntime: 'policy', hostName: 'Host', payouts: 'sng-50-30-20', participants };
  const preparing = prepareGameSession(args, { resolver: async () => ({ player: null, upper: null, notices: [] }) });
  const row = participants[0];
  participants.length = 0;
  row.name = 'Zed';
  const { loop } = await preparing;
  t.after(() => loop.requestStop().catch(() => {}));
  const state = JSON.parse(fs.readFileSync(path.join(resolveCurrentSession(store).sessionDir, 'state.json'), 'utf8'));
  // A game with a guest seats its players in a random order.
  assert.deepEqual(state.seats.map((seat) => seat.playerId).sort(), ['h1', 'p1', 'user']);
  assert.deepEqual(state.config.payouts, { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] });
  assert.equal(state.seats.find((seat) => seat.playerId === 'h1').name, 'Ann');
});

test('C15: a roster engine init would refuse does not count seats for the payouts, and nothing is started', { timeout: process.platform === 'win32' ? 120000 : 30000 }, async (t) => {
  const { prepareGameSession } = await import('../tools/game-loop.js');
  const field = (args) => { try { assertNewGameRules(args); return 'ok'; } catch (error) { return `${error.code}:${error.field}`; } };
  // One AI and a row that is not a participant: init sees two seats, where a three-place
  // structure is refused, so the launcher refuses the roster first.
  for (const participants of [[null], [{ playerId: 'h2', participantId: 'pa', name: 'Ann' }], [{ playerId: 'h1', participantId: 'pa', name: '호스트' }]]) {
    assert.equal(field({ ai: 1, participants, payouts: 'sng-50-30-20' }), 'USAGE:participants', JSON.stringify(participants));
  }
  assert.equal(field({ ai: 1, participants: [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }], payouts: 'sng-50-30-20' }), 'ok');
  // Every row is checked, not only a roster of one: two guests may not share a name.
  assert.equal(field({ ai: 1, participants: [{ playerId: 'h1', participantId: 'pa', name: 'Ann' }, { playerId: 'h2', participantId: 'pb', name: 'ANN' }],
    payouts: 'sng-50-30-20' }), 'USAGE:participants');
  // The host's name is the one the launcher writes with the roster: a guest may not take it.
  assert.equal(field({ ai: 1, participants: [{ playerId: 'h1', participantId: 'pa', name: 'Bob' }] }), 'ok');
  assert.equal(field({ ai: 1, hostName: 'Bob', participants: [{ playerId: 'h1', participantId: 'pa', name: 'Bob' }] }), 'USAGE:participants');
  // Nine seats at most, whatever the payout structure: eight AIs, a guest and the host are
  // ten, with winner-take-all asked for or left as the default.
  const guest = [{ playerId: 'h1', participantId: 'pa', name: 'Bob' }];
  assert.equal(field({ ai: 8, participants: guest }), 'USAGE:aiCount');
  // (Named, the structure itself is refused first: it has no ten-seat form.)
  assert.equal(field({ ai: 8, participants: guest, payouts: 'winner-take-all' }), 'USAGE:payouts');
  assert.equal(field({ ai: 7, participants: guest }), 'ok');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-badroster-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const resolver = async () => ({ player: null, upper: null, notices: [] });
  await assert.rejects(prepareGameSession({ storeDir: store, ai: 1, port: 0, opponentRuntime: 'policy', payouts: 'sng-50-30-20', participants: [null] },
    { resolver }), { code: 'USAGE', field: 'participants' });
  await assert.rejects(prepareGameSession({ storeDir: store, ai: 8, port: 0, opponentRuntime: 'policy', participants: guest }, { resolver }),
    { code: 'USAGE', field: 'aiCount' });
  assert.deepEqual(fs.readdirSync(store), []);
});

// Issue 406 (round i23): a payout list is its elements, read by index, at every entry point
// that keeps or forwards it: the setup, the store launcher and a loop bootstrap.
test('C16: setup and both launchers read a payout list by index, never through its iterator', { timeout: process.platform === 'win32' ? 120000 : 30000 }, async (t) => {
  const { prepareGameSession, createGameLoop } = await import('../tools/game-loop.js');
  const listed = (shares, yields) => {
    const list = [...shares];
    list[Symbol.iterator] = function* iterate() { yield* yields; };
    return list;
  };
  const unreadable = () => new Proxy([6000, 4000], { get: (target, key) => {
    if (key === 'length') throw new Error('unreadable length');
    return target[key];
  } });
  // 60/40 whose iterator gives one 10000 share keeps its two places; 40/60 whose iterator
  // gives 60/40 pays a lower place more and is refused; a list that cannot be read is refused.
  const tournament = (payouts) => normalizeSetup({ mode: 'tournament', payouts });
  assert.deepEqual(tournament(listed([6000, 4000], [10000])).payouts, [6000, 4000]);
  assert.equal(setupField(() => tournament(listed([4000, 6000], [6000, 4000]))), 'INVALID_SETUP:payouts');
  assert.equal(setupField(() => tournament(unreadable())), 'INVALID_SETUP:payouts');

  // The store launcher checks the caller's elements: 40/60 is refused before anything starts.
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-iter-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const resolver = async () => ({ player: null, upper: null, notices: [] });
  const outcome = await prepareGameSession({ storeDir: store, ai: 2, port: 0, opponentRuntime: 'policy', payouts: listed([4000, 6000], [6000, 4000]) },
    { resolver }).then((value) => value, (error) => error);
  if (outcome?.loop) await outcome.loop.requestStop().catch(() => {});
  assert.deepEqual([outcome?.code, outcome?.field], ['USAGE', 'payouts']);
  assert.deepEqual(fs.readdirSync(store), []);

  // A loop bootstrap hands init the elements (60/40, whatever the iterator gives) and refuses a
  // list it cannot read before it locks or starts anything.
  for (const [payouts, expected] of [[listed([6000, 4000], [10000]), '6000,4000'], [unreadable(), null]]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-iterboot-'));
    let initArgs = null;
    const loop = createGameLoop({ gameDir: root, resolver, opts: {
      port: 0, waitMs: 0, opponentRuntime: 'policy', pace: 'instant', resultHoldSec: 0,
      onEngineInvoke: (args) => {
        if (args[0] !== 'init') return;
        initArgs = args;
        throw Object.assign(new Error('stopped at init'), { code: 'TEST_STOP' });
      },
    } });
    t.after(async () => { await loop.requestStop().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
    const started = loop.bootstrap({ ai: 2, payouts, opponentRuntime: 'policy' });
    if (expected) {
      await assert.rejects(started, { code: 'TEST_STOP' });
      assert.equal(initArgs[initArgs.indexOf('--payouts') + 1], expected);
    } else {
      await assert.rejects(started, { code: 'USAGE', field: 'payouts' });
      assert.equal(initArgs, null);
      assert.deepEqual(fs.readdirSync(root), []);
    }
  }
});

test('C17: the store launcher reads each setting it is given once, before anything is checked', async (t) => {
  const { prepareGameSession } = await import('../tools/game-loop.js');
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-once-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  // Each case stops at the JEV check, which runs after the settings are checked and before the
  // store is touched.
  const launch = async (values) => {
    let reads = 0;
    const args = { storeDir: store, ai: 2, port: 0, opponentRuntime: 'jev', get payouts() { return values[Math.min(reads++, values.length - 1)]; } };
    const error = await prepareGameSession(args, {
      resolver: async () => ({ player: null, upper: null, notices: [] }),
      loopOptions: { jevPreflight: async () => { throw Object.assign(new Error('stopped'), { code: 'TEST_STOP' }); } },
    }).then(() => null, (failure) => failure);
    return [reads, error?.code, error?.field];
  };
  assert.deepEqual(await launch([[4000, 6000], [4000, 6000], 'winner-take-all']), [1, 'USAGE', 'payouts']);
  assert.deepEqual(await launch([[4000, 6000], [10000]]), [1, 'USAGE', 'payouts']);
  assert.deepEqual(await launch([[6000, 4000], [4000, 6000]]), [1, 'TEST_STOP', undefined]);
  assert.deepEqual(fs.readdirSync(store), []);
});

test('C18: the engine CLI refuses a saved game whose payouts were edited, writes nothing, and can still end it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-406-edited-'));
  const file = path.join(dir, 'state.json');
  const edit = (shares) => {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.config.payouts.shares = shares;
    fs.writeFileSync(file, JSON.stringify(state));
    return state;
  };
  const refuses = (args) => {
    const bytes = fs.readFileSync(file);
    const files = tree(dir);
    const out = run(ENGINE_CLI, [...args, '--game-dir', dir]);
    assert.notEqual(out.status, 0, args[0]);
    assert.equal(lastJson(out.stdout).code, 'STATE_INVALID', args[0]);
    assert.deepEqual([fs.readFileSync(file), tree(dir)], [bytes, files], args[0]);
  };
  try {
    assert.equal(run(ENGINE_CLI, ['init', '--ai', '2', '--payouts', 'sng-50-30-20', '--game-dir', dir]).status, 0);
    edit([10000]);
    refuses(['new-hand']);
    edit([5000, 3000, 2000]);
    assert.equal(run(ENGINE_CLI, ['new-hand', '--game-dir', dir]).status, 0);
    edit([5000]);
    const { hand, seats } = JSON.parse(fs.readFileSync(file, 'utf8'));
    refuses(['apply', seats[hand.toActIdx].playerId, 'fold']);
    const ended = run(ENGINE_CLI, ['end', '--result', 'abort', '--game-dir', dir]);
    assert.deepEqual([ended.status, lastJson(ended.stdout).result], [0, 'abort']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
