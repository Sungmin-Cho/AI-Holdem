// #413 PR-B2c: what B1, B2a and B2b made before the pot cap and the independent-seats solver existed, pinned by digest.
// The digests were taken from the tree of PR 452 (24b79cc), before this change touched pf-game.js and pf-solver.js:
// the games without `maxIn` and the table solver's results, in chips, ICM and with an open, must stay byte for byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildGame } from '../training/pushfold/pf-game.js';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { toySource } from './helpers/pushfold-fixtures.mjs';

const digest = (x) => createHash('sha256').update(JSON.stringify(x, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v))).digest('hex');

const GAMES = [
  { players: 2, sb: 50, bb: 100, stacks: [1000, 1000] },
  { players: 3, sb: 50, bb: 100, ante: 100, stacks: [1500, 800, 1200] },
  { players: 3, sb: 50, bb: 100, stacks: [1500, 60, 1200], utility: { kind: 'icm', prizes: [50, 30, 20] } },
  { players: 3, sb: 50, bb: 100, stacks: [1500, 1500, 1500], open: { seat: 0, chips: 250, openPct: 25 } },
  { players: 4, sb: 50, bb: 100, ante: 50, stacks: [800, 1000, 1200, 1500] },
  { players: 6, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500, 1500, 1500] },
  { players: 9, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500] },
  { players: 5, sb: 50, bb: 100, stacks: [1500, 1500, 1500, 1500, 1500], open: { seat: 1, chips: 220, openPct: 30 } },
];
const GAME_DIGESTS = [
  '8c341779fca7c9a27357d51e216e76a25dfbd5d4c16851e3d24d9ac4899740c5',
  '3f41e12da969706d9666ad9627966f40ed34e8c5b8cbc25488ebd6cbc6f4be10',
  '925bbc287b6edb9e2602cbe0524cdf75bed3f4f8a2815fbd44521e38bd95d340',
  'c63aa14516562cbe5482afe5dfeb4f05a3651d194133c6130f0a86f0d919fae1',
  'cc5cf8e8b707ab5c5a557a491582bed4e4e3919a4336f6ccc7b875052c7ab01b',
  'aed2d8a2365bace796d5124ece2a0d74cba57152337ae3e00e6613230388a032',
  '5ee616e18e5240232e36f98753a0304d32cdc30369eec6d2a7860bc6251bc639',
  'fd455b3e31433d85e268e95fe9cd45f004188cce731ef2aca9d17844e0b6bf15'
];
const SOLVES = [
  [{ players: 3, sb: 50, bb: 100, stacks: [1500, 1500, 1500] }, undefined],
  [{ players: 3, sb: 50, bb: 100, ante: 100, stacks: [1500, 800, 1200], utility: { kind: 'icm', prizes: [50, 30, 20] } }, undefined],
  [{ players: 3, sb: 50, bb: 100, stacks: [1500, 1000, 2000], utility: { kind: 'icm', prizes: [50, 30, 20] }, open: { seat: 1, chips: 220, openPct: 40 } }, { opening: [1, 0.6, 0.3, 0.1] }],
  [{ players: 2, sb: 50, bb: 100, stacks: [1500, 1500] }, undefined],
];
const SOLVE_DIGESTS = [
  '21b77f9046c2d029122414b1d7acb018d782db696b5734cf7f2bbc15d4e8feab',
  '6743258983629ab53a73d6624ae9ba46ede62a783301251a9a3a5e644dfd9844',
  'e309a7d38fccab6becbb392f54651274c6df01531b2171d702e79dfb97e998d5',
  'a153b920b27ba6e1663bb602493fb8362b706a1ecd5ab3803b2588a87cc772b6'
];

test('games without a pot cap are the games of PR 452, byte for byte', () => {
  GAMES.forEach((spec, i) => assert.equal(digest(buildGame(spec)), GAME_DIGESTS[i], `game ${i}`));
});

test('the table solver\'s results (chips, ICM, open) are the results of PR 452, byte for byte', () => {
  SOLVES.forEach(([spec, options], i) => {
    const solver = createSolver({ ...spec, maxIterations: 100 }, toySource(spec.players, 4), options);
    solver.step(100);
    assert.equal(digest(solver.result()), SOLVE_DIGESTS[i], `solve ${i}`);
  });
});
