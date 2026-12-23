// The layout model of the CI shards (#473): per-file minutes of real runs -> the minutes each Windows shard and Linux
// partition would take under a layout. Pure: no network, no clock, no process. scripts/ci-shard-timing.mjs gathers the
// data (gh, git) and calls this; the suite only tests this file on fixed input (test/ci-shard-model.test.js), and
// nothing here runs in the suite on its own.
//
// Data of a run (schemaVersion 1), one record per completed job of its first attempt:
//   { schemaVersion, run, headSha, event, attempt: 1, expected: { windows: [shard...], linux: [partition...] },
//     jobs: [{ os: 'windows'|'linux', node: '20'|'22', shard, jobMinutes, testMinutes, files: [name...], minutes: { name: min } }] }
// `files` is what the job ran under the layout of the run's own commit, and `minutes` is the time tap-file-timing gives
// each of them with its matching limited to those files (the attribution: a TAP name two files share cannot land on a
// file that was not in the job, which is the correction #470 made by hand for app-command-store and app-recovery-exit).
//
// One rule for the files a layout and a sample do not share (`place`): a file the sample timed but the layout does not
// have is dropped and reported (`unmapped`); a file the layout has but the sample did not time (a run from before the
// file was added, or a job of the run that did not succeed, so its files were not timed) takes the median of the other
// samples of its Node version that did (`filled`, reported), and counts 0 when none did (`missing`, reported). `assume`
// gives the minutes of a file no run has (one a pull request is about to add) and wins over both. The check of a run
// against its own layout and the table of a new layout both go through it.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 1;
export const WARN_MINUTES = 35;
export const VALIDATE_TOLERANCE_MINUTES = 1.5;

const JOB_NAME = /^Node (\d+)\.x \((windows|ubuntu)-latest, ([a-z0-9-]+)\)$/;
// The steps of a job that run test files: their summed duration is what a layout's shard is compared with.
const TEST_STEPS = /^(Run tests|Verify learning runtime|Verify relay proxy|Verify fresh retry)/;

/** { os, node, shard } of a job name such as `Node 20.x (windows-latest, loop-b)`; null for any other job. */
export function parseJobName(name) {
  const match = JOB_NAME.exec(name);
  if (!match) return null;
  return { node: match[1], os: match[2] === 'windows' ? 'windows' : 'linux', shard: match[3] };
}

const minutesBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / 60_000;

/** Minutes the test-running steps of a job (as the Actions API gives it) took. */
export function testStepMinutes(job) {
  return (job.steps ?? []).filter((step) => TEST_STEPS.test(step.name) && step.started_at && step.completed_at)
    .reduce((sum, step) => sum + minutesBetween(step.started_at, step.completed_at), 0);
}

export function jobMinutes(job) { return minutesBetween(job.started_at, job.completed_at); }

/** Median; the mean of the two middle values for an even count (the test.yml header's convention). */
export function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The layout a tree gives, read through the tree's own ci-shards.mjs and ci-linux-partitions.mjs (so the one of an
 * old commit, extracted, answers for that commit). Top-level *.test.js names only; the files the workflow runs in their
 * own steps are in `rest` on Windows and in every Linux partition, as the workflow has them.
 */
export async function layoutFromTree(root, importFn = (file) => import(file)) {
  const url = (name) => pathToFileURL(path.join(root, 'test', 'helpers', name)).href;
  const [shards, linux] = await Promise.all([importFn(url('ci-shards.mjs')), importFn(url('ci-linux-partitions.mjs'))]);
  const testDir = path.join(root, 'test');
  const topLevel = (name) => /^[^/]+\.test\.js$/.test(name);
  const names = fs.readdirSync(testDir).filter((file) => file.endsWith('.test.js')).sort();
  const windows = shards.partition(names);
  windows.rest = [...windows.rest, ...shards.PRE_RUN];
  const inventory = linux.testInventory(testDir);
  const partitions = {};
  for (const name of linux.LINUX_PARTITION_NAMES) partitions[name] = [...linux.linuxPartition(inventory, name).filter(topLevel), ...shards.PRE_RUN];
  return { windows, linux: partitions };
}

/** The layout a run's own jobs ran: the files of each of its jobs, by os and shard. */
export function layoutOfRun(data) {
  const out = { windows: {}, linux: {} };
  for (const job of data.jobs) out[job.os][job.shard] = [...job.files];
  return out;
}

/**
 * The samples a set of runs gives for `os`: one per (run, Node version) with at least one job, its per-file minutes
 * merged over the jobs (a file two jobs both timed, as the Linux partitions do the pre-steps, keeps the larger). A
 * (run, Node) with a shard short (the collector records successful jobs only) keeps what its other jobs timed and is
 * named in `partial`: the files of the short shard are ones the sample did not time, and `place` handles them.
 */
export function samplesOf(runs, os) {
  const samples = [];
  const partial = [];
  for (const data of runs) {
    for (const node of [...new Set(data.jobs.map((job) => job.node))].sort()) {
      const jobs = data.jobs.filter((job) => job.os === os && job.node === node);
      if (!jobs.length) continue;
      const short = data.expected[os].filter((shard) => !jobs.some((job) => job.shard === shard));
      if (short.length) partial.push({ run: data.run, node, os, reason: `no job for ${short.join(', ')}` });
      const minutes = {};
      for (const job of jobs) for (const [file, value] of Object.entries(job.minutes)) minutes[file] = Math.max(minutes[file] ?? 0, value);
      samples.push({ run: data.run, node, os, minutes });
    }
  }
  return { samples, partial };
}

/** The median minutes of each file over the samples that timed it, for the samples of one Node version. */
export function fillOf(samples) {
  const seen = {};
  for (const sample of samples) for (const [file, value] of Object.entries(sample.minutes)) (seen[file] ??= []).push(value);
  return Object.fromEntries(Object.entries(seen).map(([file, values]) => [file, median(values)]));
}

/**
 * One sample under one layout (`{ shard: [file...] }`): minutes per shard, and what the two did not share. `fill` is
 * `fillOf` the other samples (none: a file the sample did not time counts 0).
 */
export function place(sample, layout, assume = {}, fill = {}) {
  const inLayout = new Set(Object.values(layout).flat());
  const unmapped = Object.keys(sample.minutes).filter((file) => !inLayout.has(file)).sort();
  const absent = [...inLayout].filter((file) => !Object.hasOwn(sample.minutes, file) && !Object.hasOwn(assume, file));
  const filled = absent.filter((file) => Object.hasOwn(fill, file)).sort();
  const missing = absent.filter((file) => !Object.hasOwn(fill, file)).sort();
  const minutes = (file) => {
    if (Object.hasOwn(assume, file)) return assume[file];
    if (Object.hasOwn(sample.minutes, file)) return sample.minutes[file];
    return fill[file] ?? 0;
  };
  const shards = {};
  for (const [shard, files] of Object.entries(layout)) shards[shard] = files.reduce((sum, file) => sum + minutes(file), 0);
  return { shards, unmapped, missing, filled };
}

/** The model of a layout over the samples: per Node version and shard, the median and max minutes and how many samples. */
export function modelLayout(samples, layout, { assume = {} } = {}) {
  const rows = [];
  const unmapped = new Set();
  const missing = new Set();
  const filled = new Set();
  // A file a sample lacks is filled from the other samples of its Node version, never from the sample's own (it has none).
  const fills = Object.fromEntries([...new Set(samples.map((sample) => sample.node))].map((node) => [node, fillOf(samples.filter((sample) => sample.node === node))]));
  const placed = samples.map((sample) => ({ sample, ...place(sample, layout, assume, fills[sample.node]) }));
  for (const one of placed) {
    one.unmapped.forEach((file) => unmapped.add(file));
    one.missing.forEach((file) => missing.add(file));
    one.filled.forEach((file) => filled.add(file));
  }
  for (const node of [...new Set(samples.map((sample) => sample.node))].sort()) {
    for (const shard of Object.keys(layout)) {
      const values = placed.filter((one) => one.sample.node === node).map((one) => one.shards[shard]);
      rows.push({ node, shard, n: values.length, median: median(values), max: Math.max(...values) });
    }
  }
  return { rows, unmapped: [...unmapped].sort(), missing: [...missing].sort(), filled: [...filled].sort() };
}

/** Rows over the warning line (default 35 min): the shards a layout must not leave there. */
export function overLimit(rows, limit = WARN_MINUTES) {
  return rows.filter((row) => row.max > limit);
}

const one = (value) => (Number.isFinite(value) ? value.toFixed(1) : 'n/a');

/** The table for one os: a line per shard, `median/max` for each Node version, and a mark on a max over `limit`. */
export function renderTable(os, model, { limit = WARN_MINUTES } = {}) {
  const nodes = [...new Set(model.rows.map((row) => row.node))].sort();
  const shards = [...new Set(model.rows.map((row) => row.shard))];
  const lines = [`${os} (median/max test minutes; ${nodes.map((node) => `Node ${node}: ${model.rows.find((row) => row.node === node)?.n ?? 0} samples`).join(', ')})`];
  for (const shard of shards) {
    const cells = nodes.map((node) => {
      const row = model.rows.find((candidate) => candidate.node === node && candidate.shard === shard);
      return `${one(row.median)}/${one(row.max)}${row.max > limit ? '!' : ''}`;
    });
    lines.push(`  ${shard.padEnd(11)} ${cells.join(' | ')}`);
  }
  if (model.unmapped.length) lines.push(`  dropped (timed, not in the layout): ${model.unmapped.join(', ')}`);
  if (model.filled.length) lines.push(`  filled from the samples that timed them (a run from before the file, or a job of it that did not succeed): ${model.filled.join(', ')}`);
  if (model.missing.length) lines.push(`  counted 0 (in the layout, never timed): ${model.missing.join(', ')}`);
  return lines.join('\n');
}

/** The lines of the test.yml header: `shard median/max | median/max` (Node 20 | Node 22), as that header writes them. */
export function headerLines(model) {
  const nodes = [...new Set(model.rows.map((row) => row.node))].sort();
  const shards = [...new Set(model.rows.map((row) => row.shard))];
  return shards.map((shard) => `${shard} ${nodes.map((node) => {
    const row = model.rows.find((candidate) => candidate.node === node && candidate.shard === shard);
    return `${one(row.median)}/${one(row.max)}`;
  }).join(' | ')}`);
}

/**
 * Each job of a run, twice. The attribution: the minutes tap-file-timing gives the job's own files against the minutes its
 * test steps took (`gap`; past `tolerance` is `over`: time no file got). The prediction: the median over the other runs'
 * samples of the same Node version, put under this run's layout, against what the job took (`predictionDiff`, which is
 * what a layout change can be wrong by; reported, never judged, since a runner varies 25-160% on the same files).
 */
export function validateRun(data, others = [], tolerance = VALIDATE_TOLERANCE_MINUTES) {
  const layout = layoutOfRun(data);
  const out = [];
  for (const os of ['windows', 'linux']) {
    const { samples: own } = samplesOf([data], os);
    const { samples: rest } = samplesOf(others, os);
    // Every node of this os with a job: a job of a partial sample is still checked against its own files.
    for (const node of [...new Set(data.jobs.filter((job) => job.os === os).map((job) => job.node))].sort()) {
      const sample = own.find((candidate) => candidate.node === node);
      const placed = sample ? place(sample, layout[os]) : { unmapped: [], missing: [] };
      const model = rest.some((candidate) => candidate.node === node) ? modelLayout(rest.filter((candidate) => candidate.node === node), layout[os]) : null;
      for (const job of data.jobs.filter((candidate) => candidate.os === os && candidate.node === node)) {
        const predicted = model?.rows.find((row) => row.shard === job.shard) ?? null;
        // The job's own files at the job's own times: the sample's merge keeps the larger of a file two jobs both timed.
        const attributed = Object.values(job.minutes).reduce((sum, value) => sum + value, 0);
        out.push({ run: data.run, os, node, shard: job.shard, attributed, actual: job.testMinutes, jobMinutes: job.jobMinutes,
          gap: job.testMinutes - attributed, over: Math.abs(job.testMinutes - attributed) > tolerance,
          predicted: predicted ? predicted.median : NaN, predictedMax: predicted ? predicted.max : NaN, predictionDiff: predicted ? job.testMinutes - predicted.median : NaN,
          unmapped: placed.unmapped, missing: placed.missing });
      }
    }
  }
  return out;
}
