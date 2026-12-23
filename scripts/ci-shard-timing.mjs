#!/usr/bin/env node
// Re-plans the CI shards from real runs (#473). Not part of the suite: it calls `gh` and `git`. The model it runs is
// test/helpers/ci-shard-model.mjs, which the suite tests on fixed input.
//
//   node scripts/ci-shard-timing.mjs collect <run>... --out <dir> [--repo owner/name] [--allow-pr]
//       Per run: its first attempt's jobs (a rerun copy is never read), the test tree of the run's own commit
//       (git archive), each successful job's log through tap-file-timing limited to the files the job ran, and one
//       <dir>/run-<run>.json (a job that did not succeed is left out, and `table` reports its run as partial). Push
//       runs only: a pull_request run tests a merge commit the API does not name (--allow-pr takes the head commit's
//       tree instead, which is the same only for a branch that has main in it).
//   node scripts/ci-shard-timing.mjs table <dir|file>... [--tree <root>] [--assume file=min,...] [--limit 35] [--header]
//       The layout of the tree (default: this repository) over the runs' samples: median and max test minutes per
//       shard and Linux partition, per Node version. Exits 1 when a max passes --limit. --header prints the lines
//       the test.yml header uses.
//   node scripts/ci-shard-timing.mjs validate <dir|file>... [--tolerance 1.5]
//       Each run's jobs against the model: the minutes of the job's own files against its test steps (exits 1 past
//       the tolerance), and the median of the other runs' samples under the run's layout against what the job took.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { measure } from '../test/helpers/tap-file-timing.mjs';
import {
  SCHEMA_VERSION, WARN_MINUTES, VALIDATE_TOLERANCE_MINUTES, parseJobName, testStepMinutes, jobMinutes,
  layoutFromTree, samplesOf, modelLayout, overLimit, renderTable, headerLines, validateRun,
} from '../test/helpers/ci-shard-model.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(command, args, options = {}) {
  const done = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });
  if (done.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${done.status}): ${(done.stderr ?? '').slice(0, 500)}`);
  return done.stdout;
}
const gh = (endpoint) => run('gh', ['api', endpoint]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const [name, inline] = arg.slice(2).split('=');
      const boolean = ['allow-pr', 'header'].includes(name);
      flags[name] = boolean ? true : inline ?? argv[++i];
    } else positional.push(arg);
  }
  return { flags, positional };
}

function readRuns(inputs) {
  const files = inputs.flatMap((input) => (fs.statSync(input).isDirectory()
    ? fs.readdirSync(input).filter((name) => /^run-\d+\.json$/.test(name)).sort().map((name) => path.join(input, name)) : [input]));
  if (!files.length) throw new Error('no run data');
  return files.map((file) => {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.schemaVersion !== SCHEMA_VERSION) throw new Error(`${file}: schemaVersion ${data.schemaVersion}, want ${SCHEMA_VERSION}`);
    return data;
  });
}

async function collectRun(runId, { repo, out, allowPr }) {
  const info = JSON.parse(gh(`repos/${repo}/actions/runs/${runId}`));
  if (info.event !== 'push' && !(allowPr && info.event === 'pull_request')) throw new Error(`run ${runId} is a ${info.event} run (push runs only; --allow-pr takes the head commit's tree)`);
  const sha = info.head_sha;
  const have = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: ROOT }).status === 0;
  if (!have) run('git', ['fetch', '--quiet', 'origin', sha], { cwd: ROOT });
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-tree-'));
  try {
    const archive = spawnSync('sh', ['-c', `git archive ${sha} test | tar -x -C ${JSON.stringify(tree)}`], { cwd: ROOT, encoding: 'utf8' });
    if (archive.status !== 0) throw new Error(`git archive ${sha} failed: ${archive.stderr}`);
    const layout = await layoutFromTree(tree);
    const jobsPage = JSON.parse(gh(`repos/${repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100`));
    const jobs = [];
    for (const job of jobsPage.jobs) {
      const parsed = parseJobName(job.name);
      if (!parsed || job.conclusion !== 'success') continue;
      const files = layout[parsed.os][parsed.shard];
      if (!files) continue;
      const log = gh(`repos/${repo}/actions/jobs/${job.id}/logs`);
      const { rows } = measure(log, path.join(tree, 'test'), { only: files });
      const minutes = {};
      for (const row of rows) minutes[row.file] = Math.round(((minutes[row.file] ?? 0) + row.min) * 1000) / 1000;
      jobs.push({ ...parsed, jobMinutes: Math.round(jobMinutes(job) * 100) / 100, testMinutes: Math.round(testStepMinutes(job) * 100) / 100, files, minutes });
    }
    const data = { schemaVersion: SCHEMA_VERSION, run: Number(runId), headSha: sha, event: info.event, attempt: 1,
      expected: { windows: Object.keys(layout.windows), linux: Object.keys(layout.linux) }, jobs };
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, `run-${runId}.json`), `${JSON.stringify(data, null, 1)}\n`);
    return data;
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
}

function parseAssume(text) {
  const out = {};
  for (const part of (text ?? '').split(',').filter(Boolean)) {
    const [name, value] = part.split('=');
    if (!name || !Number.isFinite(Number(value))) throw new Error(`--assume wants file=minutes, got ${part}`);
    out[name] = Number(value);
  }
  return out;
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, layoutOf = layoutFromTree } = {}) {
  const [command, ...rest] = argv;
  const { flags, positional } = parseArgs(rest);
  if (command === 'collect') {
    if (!positional.length || !flags.out) throw new Error('usage: collect <run>... --out <dir> [--repo owner/name] [--allow-pr]');
    const repo = flags.repo ?? run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd: ROOT }).trim();
    for (const id of positional) {
      const data = await collectRun(id, { repo, out: flags.out, allowPr: Boolean(flags['allow-pr']) });
      stdout.write(`run ${id}: ${data.jobs.length} jobs, head ${data.headSha.slice(0, 7)}\n`);
    }
    return 0;
  }
  if (command === 'table') {
    const runs = readRuns(positional);
    const layout = await layoutOf(path.resolve(flags.tree ?? ROOT));
    const limit = Number(flags.limit ?? WARN_MINUTES);
    const assume = parseAssume(flags.assume);
    let bad = 0;
    for (const osName of ['windows', 'linux']) {
      const { samples, partial } = samplesOf(runs, osName);
      for (const entry of partial) stdout.write(`partial ${entry.os} Node ${entry.node} of run ${entry.run}: ${entry.reason} (its files count as ones the run did not have)\n`);
      if (!samples.length) continue;
      const model = modelLayout(samples, layout[osName], { assume });
      stdout.write(`${renderTable(osName, model, { limit })}\n`);
      if (flags.header) stdout.write(`${headerLines(model).map((line) => `#   ${line}`).join('\n')}\n`);
      bad += overLimit(model.rows, limit).length;
    }
    if (bad) stdout.write(`${bad} shard row(s) over ${limit} min\n`);
    return bad ? 1 : 0;
  }
  if (command === 'validate') {
    const tolerance = Number(flags.tolerance ?? VALIDATE_TOLERANCE_MINUTES);
    let bad = 0;
    const runs = readRuns(positional);
    for (const data of runs) {
      for (const row of validateRun(data, runs.filter((other) => other !== data), tolerance)) {
        const predicted = Number.isFinite(row.predicted) ? `${row.predicted.toFixed(1)}/${row.predictedMax.toFixed(1)}  diff ${row.predictionDiff.toFixed(1)}` : 'n/a';
        stdout.write(`run ${row.run} ${row.os} Node ${row.node} ${row.shard.padEnd(11)} files ${row.attributed.toFixed(1)}  steps ${row.actual.toFixed(1)}  job ${row.jobMinutes.toFixed(1)}  gap ${row.gap.toFixed(1)}${row.over ? ' OVER' : ''}  others' median/max ${predicted}\n`);
        if (row.over) bad += 1;
      }
    }
    return bad ? 1 : 0;
  }
  throw new Error('usage: ci-shard-timing.mjs collect|table|validate (see the head of this file)');
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct && !process.env.NODE_TEST_CONTEXT) {
  try { process.exit(await main()); } catch (error) { process.stderr.write(`${error.message}\n`); process.exit(2); }
}
