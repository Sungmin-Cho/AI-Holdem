// The layout model of the CI shards (#473), on fixed input: the runs in test/fixtures/ci-shard-model are written by hand,
// so every number below can be checked on paper. Nothing here reads the network, `gh` or git; the collector in
// scripts/ci-shard-timing.mjs is not run by the suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSION, WARN_MINUTES, median, parseJobName, testStepMinutes, jobMinutes, layoutFromTree, layoutOfRun, samplesOf, place, modelLayout,
  overLimit, renderTable, headerLines, validateRun,
} from './helpers/ci-shard-model.mjs';
import { measure } from './helpers/tap-file-timing.mjs';
import { main } from '../scripts/ci-shard-timing.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { PRE_RUN, repoRootFrom } from './helpers/ci-shards.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'ci-shard-model');
const read = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const RUNS = () => [read('run-0001.json'), read('run-0002.json')];
const F = (name) => `${name}.test.js`;
// A layout the fixtures were not run under: f5 was never timed, f6 (timed in run 2) is not in it.
const LAYOUT = { a: [F('f1'), F('f3')], b: [F('f2'), F('f4'), F('f5')] };

test('the fixtures are of the schema the model reads', () => {
  for (const data of RUNS()) assert.equal(data.schemaVersion, SCHEMA_VERSION);
});

test('a job name gives its os, Node version and shard, and any other job gives nothing', () => {
  const { jobs } = read('jobs-run.json');
  assert.deepEqual(parseJobName(jobs[0].name), { node: '20', os: 'windows', shard: 'loop-b' });
  assert.deepEqual(parseJobName(jobs[1].name), { node: '22', os: 'linux', shard: 'mixed' });
  assert.equal(parseJobName(jobs[2].name), null);
  assert.equal(parseJobName(jobs[3].name), null);
});

test('the test steps of a job are summed; set-up and upload are not', () => {
  const { jobs } = read('jobs-run.json');
  // 1.5 (relay proxy pre-step) + 25 (Run tests); the job as a whole took 30.
  assert.equal(testStepMinutes(jobs[0]), 26.5);
  assert.equal(jobMinutes(jobs[0]), 30);
  assert.equal(testStepMinutes(jobs[1]), 18.5);
  assert.equal(testStepMinutes(jobs[2]), 0);
});

test('the median of an even count is the mean of the two middle values', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.ok(Number.isNaN(median([])));
});

test('a sample whose run lacks one of its shards keeps the files its other jobs timed and is named as partial', () => {
  const { samples, partial } = samplesOf(RUNS(), 'windows');
  assert.deepEqual(samples.map((sample) => [sample.run, sample.node]), [[1, '20'], [1, '22'], [2, '20'], [2, '22']]);
  // Run 2's Node 22 has no job for b: only a's files are timed.
  assert.deepEqual(samples[3].minutes, { [F('f1')]: 13, [F('f2')]: 7 });
  assert.deepEqual(partial, [{ run: 2, node: '22', os: 'windows', reason: 'no job for b' }]);
  // A run with no job of an os at all gives nothing for it, and is not a partial sample.
  assert.deepEqual(samplesOf(RUNS(), 'linux').samples.map((sample) => [sample.run, sample.node]), [[1, '20']]);
  assert.deepEqual(samplesOf(RUNS(), 'linux').partial, []);
  // Every partial sample is named, each with every job it is short of.
  const [, two] = RUNS();
  two.expected.windows.push('c');
  assert.deepEqual(samplesOf([two], 'windows').partial, [
    { run: 2, node: '20', os: 'windows', reason: 'no job for c' },
    { run: 2, node: '22', os: 'windows', reason: 'no job for b, c' },
  ]);
});

test('the files of a job that did not succeed take the same rule as the files a run was too old to have', () => {
  const [one, two] = RUNS();
  const layout = { a: [F('f1'), F('f2')], b: [F('f3'), F('f4')] };
  // Run 2's Node 22 b job is missing: its files are filled with the median of the Node 22 samples that timed them (run 1: 9 and 3).
  const model = modelLayout(samplesOf([one, two], 'windows').samples, layout);
  assert.deepEqual(model.rows.filter((row) => row.node === '22').map((row) => [row.shard, row.n, row.median, row.max]), [['a', 2, 19, 20], ['b', 2, 12, 12]]);
  assert.deepEqual([model.filled, model.missing], [[F('f3'), F('f4')], []]);
  // With no sample of that Node version that timed them they count 0 and are listed, as any file no run timed is.
  const alone = modelLayout(samplesOf([two], 'windows').samples, layout);
  assert.deepEqual(alone.rows.filter((row) => row.node === '22').map((row) => [row.shard, row.median]), [['a', 20], ['b', 0]]);
  assert.deepEqual([alone.filled, alone.missing], [[], [F('f3'), F('f4')]]);
  // A file a failed job timed is not read in part: its other jobs' minutes are used as they are.
  assert.equal(samplesOf([two], 'windows').samples.find((sample) => sample.node === '22').minutes[F('f1')], 13);
});

test('a file two jobs of a sample both timed keeps the larger time, whichever job comes first', () => {
  const [sample] = samplesOf(RUNS(), 'linux').samples;
  assert.equal(sample.minutes[F('gate')], 1.5);
  const reversed = RUNS();
  reversed[0].jobs.reverse();
  assert.equal(samplesOf(reversed, 'linux').samples[0].minutes[F('gate')], 1.5);
});

test('a file the sample timed and the layout does not have is dropped; one the layout has and the sample did not time counts 0', () => {
  const sample = samplesOf(RUNS(), 'windows').samples.find((one) => one.run === 2 && one.node === '20');
  const placed = place(sample, LAYOUT);
  assert.deepEqual(placed.shards, { a: 11 + 9, b: 6 + 1 + 0 });
  assert.deepEqual([placed.unmapped, placed.missing], [[F('f6')], [F('f5')]]);
  // `assume` gives the minutes of a file no run timed (a file a pull request is about to add), and it is not missing then.
  const assumed = place(sample, LAYOUT, { [F('f5')]: 4 });
  assert.deepEqual([assumed.shards.b, assumed.missing], [11, []]);
});

test('the model of a layout is the median and max per Node version and shard over the samples', () => {
  const { samples } = samplesOf(RUNS(), 'windows');
  const model = modelLayout(samples, LAYOUT);
  assert.deepEqual(model.rows, [
    { node: '20', shard: 'a', n: 2, median: 19, max: 20 },
    { node: '20', shard: 'b', n: 2, median: 7, max: 7 },
    { node: '22', shard: 'a', n: 2, median: 21.5, max: 22 },
    { node: '22', shard: 'b', n: 2, median: 9.5, max: 10 },
  ]);
  assert.deepEqual([model.unmapped, model.missing, model.filled], [[F('f6')], [F('f5')], [F('f3'), F('f4')]]);
});

test('a file a run from before it lacks takes the median of the samples that timed it, by Node version, and counts 0 when none did', () => {
  const { samples } = samplesOf(RUNS(), 'windows');
  // f6 was timed by run 2's Node 20 sample only (1 min): Node 20's run 1 is filled with it; Node 22 has no sample that timed it.
  const model = modelLayout(samples, { a: [F('f1'), F('f6')], b: [F('f2'), F('f3'), F('f4')] });
  assert.deepEqual(model.rows.filter((row) => row.shard === 'a').map((row) => [row.node, row.n, row.median, row.max]), [['20', 2, 11.5, 12], ['22', 2, 12.5, 13]]);
  // f3 and f4 are filled too: run 2's Node 22 has no job for b, which ran them.
  assert.deepEqual([model.filled, model.missing, model.unmapped], [[F('f3'), F('f4'), F('f6')], [F('f6')], []]);
  // `assume` wins over what the samples say.
  const assumed = modelLayout(samples, { a: [F('f1'), F('f6')] }, { assume: { [F('f6')]: 5 } });
  assert.deepEqual(assumed.rows.map((row) => [row.node, row.max]), [['20', 16], ['22', 18]]);
  assert.deepEqual([assumed.filled, assumed.missing], [[], []]);
});

test('a file a sample lacks takes the median, not the largest, of the samples that timed it', () => {
  const sample = (run, minutes) => ({ run, node: '20', os: 'windows', minutes });
  const samples = [sample(1, { [F('f1')]: 1, [F('f7')]: 2 }), sample(2, { [F('f1')]: 1, [F('f7')]: 8 }), sample(3, { [F('f1')]: 1 })];
  const model = modelLayout(samples, { a: [F('f1'), F('f7')] });
  // The third sample is filled with (2 + 8) / 2 = 5; the first two are what they timed.
  assert.deepEqual([model.rows[0].median, model.rows[0].max, model.filled], [6, 9, [F('f7')]]);
  assert.equal(place(samples[2], { a: [F('f1'), F('f7')] }, {}, { [F('f7')]: 5 }).shards.a, 6);
});

test('the rule for files the data and the layout do not share is the same in the table and in the check of a run', () => {
  const [one, two] = RUNS();
  // Run 2's own layout has f6 in b; under run 1's layout (no f6) its minutes are dropped, and the check of run 2 against run 1's data counts f6 as missing.
  const checked = validateRun(two, [one]);
  const b = checked.find((row) => row.os === 'windows' && row.node === '20' && row.shard === 'b');
  assert.deepEqual([b.attributed, b.missing, b.unmapped], [11, [], []]);
  assert.equal(b.predicted, 10);
  assert.deepEqual(modelLayout(samplesOf([one], 'windows').samples, layoutOfRun(two).windows).missing, [F('f6')]);
});

test('the table and the header lines are rendered from the rows, with a mark on a max over the line', () => {
  const { samples } = samplesOf(RUNS(), 'windows');
  const model = modelLayout(samples, LAYOUT);
  assert.equal(renderTable('windows', model), [
    'windows (median/max test minutes; Node 20: 2 samples, Node 22: 2 samples)',
    '  a           19.0/20.0 | 21.5/22.0',
    '  b           7.0/7.0 | 9.5/10.0',
    `  dropped (timed, not in the layout): ${F('f6')}`,
    `  filled from the samples that timed them (a run from before the file, or a job of it that did not succeed): ${F('f3')}, ${F('f4')}`,
    `  counted 0 (in the layout, never timed): ${F('f5')}`,
  ].join('\n'));
  assert.deepEqual(headerLines(model), ['a 19.0/20.0 | 21.5/22.0', 'b 7.0/7.0 | 9.5/10.0']);
  assert.match(renderTable('windows', model, { limit: 21.5 }), /a {11}19\.0\/20\.0 \| 21\.5\/22\.0!/);
  assert.deepEqual(overLimit(model.rows, 21.5).map((row) => [row.node, row.shard]), [['22', 'a']]);
  // The max is what is judged, not the median: shard a on Node 20 is 19 median, 20 max.
  assert.deepEqual(overLimit(model.rows, 19.5).map((row) => [row.node, row.shard]), [['20', 'a'], ['22', 'a']]);
  assert.match(renderTable('windows', model, { limit: 19.5 }), /a {11}19\.0\/20\.0! \| 21\.5\/22\.0!/);
  assert.equal(overLimit(model.rows).length, 0);
  assert.equal(WARN_MINUTES, 35);
});

test('the Linux partitions take a pre-step file once, at the larger time', () => {
  const { samples } = samplesOf(RUNS(), 'linux');
  const model = modelLayout(samples, { x: [F('f1'), F('f3'), F('gate')], y: [F('f2'), F('f4'), F('gate')] });
  assert.deepEqual(model.rows.map((row) => [row.shard, row.median, row.max]), [['x', 8.5, 8.5], ['y', 4.5, 4.5]]);
});

test('a run is checked against its own files, and against the median of the other runs under its layout', () => {
  const [one, two] = RUNS();
  const rows = validateRun(one, [two]).filter((row) => row.os === 'windows');
  const key = (row) => `${row.node}/${row.shard}`;
  const by = Object.fromEntries(rows.map((row) => [key(row), row]));
  // Run 1, Node 20, shard a: its files 10 + 5 = 15 against 15.4 min of steps; run 2's Node 20 sample puts f1 + f2 at 17.
  assert.equal(by['20/a'].attributed, 15);
  assert.ok(Math.abs(by['20/a'].gap - 0.4) < 1e-9);
  assert.equal(by['20/a'].over, false);
  assert.equal(by['20/a'].predicted, 17);
  assert.ok(Math.abs(by['20/a'].predictionDiff - (15.4 - 17)) < 1e-9);
  // Run 2's Node 22 has only a's job: it predicts a, and b's files, which no other run timed, count 0.
  assert.deepEqual([by['22/a'].predicted, by['22/b'].predicted], [20, 0]);
  // A job's own files, not the sample's merge: Linux partition x timed gate at 1 min, y at 1.5, and x's files are 4 + 3 + 1 = 8.
  const linux = Object.fromEntries(validateRun(one, [two]).filter((row) => row.os === 'linux').map((row) => [row.shard, row]));
  assert.deepEqual([linux.x.attributed, linux.y.attributed], [8, 4.5]);
  assert.ok(Math.abs(linux.x.gap - 0.3) < 1e-9);
  assert.equal(validateRun(one, [two], 0.25).find((row) => row.os === 'linux' && row.shard === 'x').over, true);
  // Time the steps took that no file got is past the tolerance when it is large.
  const slow = structuredClone(one);
  slow.jobs[0].testMinutes = 20;
  const windowsA = (data) => validateRun(data, [two], 1.5).find((row) => row.node === '20' && row.shard === 'a' && row.os === 'windows');
  assert.equal(windowsA(slow).over, true);
  // And fewer minutes of steps than its files add up to is just as far off.
  const fast = structuredClone(one);
  fast.jobs[0].testMinutes = 13;
  assert.ok(windowsA(fast).gap < 0);
  assert.equal(windowsA(fast).over, true);
  // A job of a partial sample (run 2's Windows Node 22 has no b) is checked against its own files.
  const partial = structuredClone(two);
  partial.jobs.find((job) => job.os === 'windows' && job.node === '22').testMinutes = 23;
  const checked22 = validateRun(partial, [one], 1.5).find((row) => row.os === 'windows' && row.node === '22' && row.shard === 'a');
  assert.deepEqual([checked22.attributed, checked22.over], [20, true]);
});

// What tap-file-timing's matching limited to the files a job ran does (#470 counted these back by hand): two files name
// a test the same, and the job ran the later one only.
test('a test name two files share goes to the file the job ran when the job\'s files are given', () => {
  const dir = createOwnedTempDir('ci-shard-model');
  const tests = path.join(dir, 'test');
  fs.mkdirSync(tests);
  // The first names the test with a template, the second exactly: unrestricted, the exact name outbids the template.
  fs.writeFileSync(path.join(tests, 'app-command-store.test.js'), "test('only here', () => {});\ntest(`shared ${kind}`, () => {});\n");
  fs.writeFileSync(path.join(tests, 'app-recovery-exit.test.js'), "test('shared name', () => {});\n");
  const log = [
    '2026-12-20T10:00:00.0000000Z ##[group]Run npm run test:ci:windows -- study-a',
    '2026-12-20T10:00:00.0000000Z # Subtest: only here',
    '2026-12-20T10:01:00.0000000Z ok 1 - only here',
    '2026-12-20T10:01:00.0000000Z # Subtest: shared name',
    '2026-12-20T10:04:00.0000000Z ok 2 - shared name',
  ].join('\r\n');
  const rows = (only) => Object.fromEntries(measure(log, tests, { only }).rows.map((row) => [row.file, row.min]));
  // Unrestricted, the exact name goes to app-recovery-exit and three of the four minutes are its.
  assert.deepEqual(rows(null), { 'app-command-store.test.js': 1, 'app-recovery-exit.test.js': 3 });
  // Limited to the job's file, they are app-command-store's.
  assert.deepEqual(rows(['app-command-store.test.js']), { 'app-command-store.test.js': 4 });
});

test('the layout of this tree puts every top-level test file in one Windows shard, and the pre-steps in rest and in every Linux partition', async () => {
  const root = repoRootFrom();
  const layout = await layoutFromTree(root);
  const files = fs.readdirSync(path.join(root, 'test')).filter((name) => name.endsWith('.test.js')).sort();
  const windows = Object.values(layout.windows).flat();
  assert.deepEqual([...new Set(windows)].sort(), files);
  assert.equal(windows.length, files.length);
  for (const name of PRE_RUN) assert.ok(layout.windows.rest.includes(name), name);
  for (const [partition, list] of Object.entries(layout.linux)) for (const name of PRE_RUN) assert.ok(list.includes(name), `${partition}:${name}`);
  // Every test file runs in exactly one Linux partition (the pre-steps in all of them).
  const linux = Object.values(layout.linux).flat().filter((name) => !PRE_RUN.includes(name));
  assert.deepEqual([...linux].sort(), files.filter((name) => !PRE_RUN.includes(name)));
});

test('the table command reads the runs, prints the model and fails when a max passes the line', async () => {
  const layoutOf = async () => ({ windows: LAYOUT, linux: { x: [F('f1'), F('f3'), F('gate')], y: [F('f2'), F('f4'), F('gate')] } });
  const run = async (args) => {
    let out = '';
    const code = await main(['table', FIXTURES, ...args], { stdout: { write: (text) => { out += text; } }, layoutOf });
    return { code, out };
  };
  const ok = await run([]);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /^partial windows Node 22 of run 2: no job for b \(its files count as ones the run did not have\)$/m);
  assert.match(ok.out, /windows \(median\/max test minutes; Node 20: 2 samples, Node 22: 2 samples\)/);
  assert.match(ok.out, /linux \(median\/max test minutes; Node 20: 1 samples\)/);
  const over = await run(['--limit', '21.5', '--header']);
  assert.equal(over.code, 1);
  assert.match(over.out, /1 shard row\(s\) over 21\.5 min/);
  assert.match(over.out, /^#   a 19\.0\/20\.0 \| 21\.5\/22\.0$/m);
  // A file no run timed takes the minutes `--assume` gives it.
  const assumed = await run(['--assume', `${F('f5')}=20`]);
  assert.equal(assumed.code, 0);
  assert.match(assumed.out, /b {11}27\.0\/27\.0 \| 29\.5\/30\.0/);
  assert.doesNotMatch(assumed.out, /counted 0/);
});

test('the validate command reports each job and fails when the files and the steps part by more than the tolerance', async () => {
  const run = async (args) => {
    let out = '';
    const code = await main(['validate', FIXTURES, ...args], { stdout: { write: (text) => { out += text; } } });
    return { code, out };
  };
  const loose = await run([]);
  assert.equal(loose.code, 0);
  assert.match(loose.out, /run 1 windows Node 20 a {11}files 15\.0 {2}steps 15\.4 {2}job 17\.0 {2}gap 0\.4 {2}others' median\/max 17\.0\/17\.0 {2}diff -1\.6/);
  const strict = await run(['--tolerance', '0.1']);
  assert.equal(strict.code, 1);
  assert.match(strict.out, /OVER/);
});
