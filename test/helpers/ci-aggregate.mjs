import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedNetworkCall } from '../../tools/bounded-network-call.js';
import { loadWorkflow, jobLegs } from './workflow-matrix.mjs';

// #407: the required checks `linux-suite` and `windows-suite` must not pass when a matrix leg never ran.
// A leg that was cancelled before it got a runner has no steps, and `needs.<job>.result` has been seen to
// report `success` for such a run (stats-forge/github-stats-forge run 40772040230). So the aggregate
// passes only when BOTH hold:
//   1. `needs.<job>.result` is `success` (NEEDS_RESULT), and
//   2. the jobs API of the aggregate's own attempt has, for every leg the workflow's matrix expands to
//      (workflow-matrix.mjs; no second list), exactly one job of that name that is completed with
//      conclusion success and ran in this attempt.
// GET .../actions/runs/{run}/attempts/{attempt}/jobs lists each job name once: a leg that a partial or
// failed-only re-run did not run again is a copy of its last result, with a new id and run_attempt =
// the current attempt (measured on run 50185158849, six attempts). `filter=all` is not used: it keeps
// every attempt's job, so an old success would hide a newer failure.
// Not being able to read the API (network, timeout, 5xx, 429 after the retries, 403/404, a malformed
// body) fails the aggregate: a GitHub API outage blocks merging until a re-run, which is accepted.
export const REQUEST_BUDGET_MS = 20_000;
export const TOTAL_BUDGET_MS = 120_000;
export const MAX_ATTEMPTS = 3;
export const RETRY_DELAYS_MS = [2_000, 5_000];
export const PER_PAGE = 100;
const MAX_PAGES = 20;

export class AggregateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AggregateError';
  }
}

const sleepFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// One page of the attempt's jobs, with bounded retries on transient failures.
async function fetchPage({ url, token, fetchFn, sleep, now, deadline, requestBudgetMs, totalBudgetMs }) {
  let lastTransient = 'no attempt was made';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (now() >= deadline) throw new AggregateError(`jobs API: the ${totalBudgetMs / 1000}s budget ran out (${lastTransient})`);
    const budget = boundedNetworkCall(Math.min(requestBudgetMs, Math.max(1, Math.ceil(deadline - now()))));
    try {
      const response = await budget.settle(fetchFn(url, {
        signal: budget.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ci-aggregate',
        },
      }));
      const { status } = response;
      if (status === 429 || status >= 500) {
        await budget.settle(response.body?.cancel?.()).catch(() => {});
        lastTransient = `HTTP ${status}`;
      } else if (status < 200 || status >= 300) {
        await budget.settle(response.body?.cancel?.()).catch(() => {});
        throw new AggregateError(`jobs API answered HTTP ${status} (a token without actions: read, or a run that is not visible to it, ends here)`);
      } else {
        const body = await budget.settle(response.json());
        if (body === null || typeof body !== 'object' || !Array.isArray(body.jobs) || !Number.isInteger(body.total_count)) {
          throw new AggregateError('jobs API answered a body without jobs and total_count');
        }
        return body;
      }
    } catch (error) {
      if (error instanceof AggregateError) throw error;
      lastTransient = error?.name === 'TimeoutError' ? `no answer in ${requestBudgetMs / 1000}s` : `request failed: ${error?.message ?? error}`;
    } finally {
      budget.release();
    }
    if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS.at(-1));
  }
  throw new AggregateError(`jobs API: still failing after ${MAX_ATTEMPTS} attempts (${lastTransient})`);
}

// Every job of one attempt of a run, page by page until total_count is reached.
export async function fetchAttemptJobs({
  apiUrl = 'https://api.github.com', repository, runId, runAttempt, token, fetchFn = globalThis.fetch, sleep = sleepFor, now = Date.now,
  requestBudgetMs = REQUEST_BUDGET_MS, totalBudgetMs = TOTAL_BUDGET_MS,
}) {
  const deadline = now() + totalBudgetMs;
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${repository}/actions/runs/${runId}/attempts/${runAttempt}/jobs`;
  const jobs = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await fetchPage({
      url: `${base}?per_page=${PER_PAGE}&page=${page}`, token, fetchFn, sleep, now, deadline, requestBudgetMs, totalBudgetMs,
    });
    jobs.push(...body.jobs);
    if (jobs.length >= body.total_count) return jobs;
    if (!body.jobs.length) break;
  }
  throw new AggregateError('jobs API: fewer jobs were listed than its total_count');
}

// Judges the expected leg names against the attempt's jobs. Returns one verdict per leg, in order.
export function judgeLegs(expectedNames, jobs, runAttempt) {
  return expectedNames.map((name) => {
    const found = jobs.filter((job) => job.name === name);
    const verdict = { name, ok: false, id: null, runAttempt: null, status: null, conclusion: null, reason: '' };
    if (found.length === 0) { verdict.reason = 'no job of this name in the attempt'; return verdict; }
    if (found.length > 1) { verdict.reason = `${found.length} jobs of this name (ids ${found.map((job) => job.id).join(', ')})`; return verdict; }
    const [job] = found;
    Object.assign(verdict, { id: job.id ?? null, runAttempt: job.run_attempt ?? null, status: job.status ?? null, conclusion: job.conclusion ?? null });
    if (job.status !== 'completed') verdict.reason = `status is ${job.status}, not completed`;
    else if (job.conclusion !== 'success') verdict.reason = `conclusion is ${job.conclusion}, not success`;
    else if (Number(job.run_attempt) !== Number(runAttempt)) verdict.reason = `run_attempt is ${job.run_attempt}, not ${runAttempt}`;
    else verdict.ok = true;
    return verdict;
  });
}

export function verdictLine(verdict) {
  const fields = `id=${verdict.id ?? '-'} run_attempt=${verdict.runAttempt ?? '-'} status=${verdict.status ?? '-'} conclusion=${verdict.conclusion ?? '-'}`;
  return `${verdict.ok ? 'ok  ' : 'FAIL'} ${verdict.name} | ${fields}${verdict.reason ? ` | ${verdict.reason}` : ''}`;
}

// The names the workflow's matrix expands to for one job id, as the aggregate waits for them.
export function expectedLegNames(workflowText, jobId) {
  return jobLegs(loadWorkflow(workflowText), jobId).map((leg) => leg.name);
}

function usage(stderr) {
  stderr.write('usage: ci-aggregate.mjs <job id of the matrix job> [--workflow <path>]\n'
    + 'env: NEEDS_RESULT, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, optional GITHUB_API_URL\n');
  return 2;
}

export async function main(argv = process.argv.slice(2), {
  env = process.env,
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
  readFile = (file) => fs.readFileSync(file, 'utf8'),
  fetchFn = globalThis.fetch,
  sleep = sleepFor,
  now = Date.now,
  stdout = { write: (text) => fs.writeSync(1, text) },
  stderr = { write: (text) => fs.writeSync(2, text) },
} = {}) {
  const rest = [...argv];
  let workflow = '.github/workflows/test.yml';
  const flag = rest.indexOf('--workflow');
  if (flag >= 0) {
    workflow = rest[flag + 1];
    rest.splice(flag, 2);
  }
  if (rest.length !== 1 || !workflow || rest[0].startsWith('-')) return usage(stderr);
  const [jobId] = rest;
  // A message never carries the token, whatever produced it.
  const clean = (text) => (env.GITHUB_TOKEN ? String(text).split(env.GITHUB_TOKEN).join('***') : String(text));
  const fail = (message) => {
    stderr.write(`${clean(message)}\n`);
    return 1;
  };
  for (const name of ['GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) {
    if (!env[name]) return fail(`${name} is not set`);
  }
  let names;
  try {
    names = expectedLegNames(readFile(path.resolve(root, workflow)), jobId);
  } catch (error) {
    return fail(`cannot work out the legs of job "${jobId}" from ${workflow}: ${error.message}`);
  }
  if (!names.length) return fail(`job "${jobId}" expands to no legs`);
  stdout.write(`${names.length} legs expected of job "${jobId}", attempt ${env.GITHUB_RUN_ATTEMPT}; needs result: ${env.NEEDS_RESULT || '(not set)'}\n`);
  let jobs;
  try {
    jobs = await fetchAttemptJobs({
      apiUrl: env.GITHUB_API_URL || undefined,
      repository: env.GITHUB_REPOSITORY,
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
      token: env.GITHUB_TOKEN,
      fetchFn,
      sleep,
      now,
    });
  } catch (error) {
    return fail(`cannot read the jobs of the run: ${error.message}`);
  }
  const verdicts = judgeLegs(names, jobs, env.GITHUB_RUN_ATTEMPT);
  for (const verdict of verdicts) stdout.write(`${verdictLine(verdict)}\n`);
  const bad = verdicts.filter((verdict) => !verdict.ok);
  const needsOk = env.NEEDS_RESULT === 'success';
  if (!needsOk) stderr.write(`FAIL needs result of job "${jobId}" is ${env.NEEDS_RESULT ? `"${env.NEEDS_RESULT}"` : 'not set'}, not "success"\n`);
  if (bad.length) stderr.write(`FAIL ${bad.length} of ${verdicts.length} legs did not succeed: ${bad.map((verdict) => verdict.name).join('; ')}\n`);
  if (needsOk && !bad.length) {
    stdout.write(`all ${verdicts.length} legs succeeded in attempt ${env.GITHUB_RUN_ATTEMPT}\n`);
    return 0;
  }
  return 1;
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct && !process.env.NODE_TEST_CONTEXT) process.exit(await main());
