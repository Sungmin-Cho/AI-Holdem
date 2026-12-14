import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliModeDefaults, normalizeSetup, setupToArgs } from '../shared/game-setup.js';
import { assertNewGameRules, engineInitFlags, parseGameLoopArgs } from '../tools/game-loop.js';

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
  const parsed = parseGameLoopArgs(['--ai', '2', '--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '5000,3000,2000']);
  assert.deepEqual([parsed.ante, parsed.anteBbPercent, parsed.payouts], ['bb', 50, [5000, 3000, 2000]]);
  const flags = engineInitFlags(parsed);
  assert.deepEqual(flags.slice(flags.indexOf('--ante')), ['--ante', 'bb', '--ante-bb-percent', '50', '--payouts', '5000,3000,2000']);
  assert.deepEqual(engineInitFlags({ ante: 'off', payouts: 'sng-50-30-20' }), ['--payouts', 'sng-50-30-20']);
  for (const argv of [['--ante-bb-percent', '50'], ['--ante', 'ante'], ['--resume', '--ante', 'bb'], ['--resume', '--payouts', 'sng-50-30-20'],
    ['--mode', 'cash-training', '--payouts', 'sng-50-30-20'], ['--ante', 'bb', '--ante-bb-percent', '101']]) {
    assert.throws(() => parseGameLoopArgs(argv), { code: 'USAGE' }, argv.join(' '));
  }
  // Without a mode, a tournament-only option keeps the tournament (as --stack does).
  assert.equal(cliModeDefaults({ storeDir: '/s', ante: 'bb' }).mode, undefined);
  assert.equal(cliModeDefaults({ storeDir: '/s', payouts: 'sng-50-30-20' }).mode, undefined);
  assert.equal(cliModeDefaults({ storeDir: '/s', ante: 'off' }).mode, 'cash-training');
  assert.throws(() => assertNewGameRules({ ai: 1, payouts: 'sng-50-30-20' }), { code: 'USAGE' });
  assert.throws(() => assertNewGameRules({ ai: 2, mode: 'cash-training', ante: 'bb' }), { code: 'USAGE' });
  assertNewGameRules({ ai: 2, payouts: 'sng-50-30-20', ante: 'bb', anteBbPercent: 10 });
  assertNewGameRules({ ai: 1 });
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
    assert.throws(() => initGameDir(dir, { aiCount: 2, startStack, force: true }), { code: 'BAD_CONFIG' });
    assert.deepEqual(tree(dir), files);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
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
      ['--ai', '8', '--stack', '1100000000000001', '--payouts', 'mtt-ft-9']]) {
      const out = run(GAME_LOOP, ['--game-dir', dir, '--force', ...extra]);
      assert.equal(out.status, 2, extra.join(' ') + out.stdout + out.stderr);
      assert.deepEqual(tree(dir), files);
      assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
