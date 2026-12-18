import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedNetworkCall } from '../../tools/bounded-network-call.js';
import { loadWorkflow, jobLegs } from './workflow-matrix.mjs';

// #407: the required checks `linux-suite` and `windows-suite` must not pass when a matrix leg never ran.
// A leg that was cancelled before it got a runner has no steps, and `needs.<job>.result` has been seen to
// report `success` for such a run (reported in issue 407). So the aggregate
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

// Does a Link header advertise a next page? The header is read as RFC 8288 does: link-values split at commas
// outside `<...>` and quotes, parameters at semicolons outside quotes; only a parameter NAMED `rel` counts (text
// inside another parameter's quoted value, such as title="rel=next", does not), its value may be quoted, hold
// several relation tokens ("last next") and have blanks around the `=`.
function splitOutside(text, separator) {
  const parts = [];
  let current = '';
  let quoted = false;
  let angle = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) { i += 1; current += text[i]; } else if (ch === '"') quoted = false;
    } else if (angle) {
      current += ch;
      if (ch === '>') angle = false;
    } else if (ch === '"') { quoted = true; current += ch; } else if (ch === '<') { angle = true; current += ch; } else if (ch === separator) { parts.push(current); current = ''; } else current += ch;
  }
  parts.push(current);
  return parts;
}

export function advertisesNext(link) {
  if (link === null || link === undefined) return false;
  for (const value of splitOutside(String(link), ',')) {
    const [, ...params] = splitOutside(value, ';');
    for (const param of params) {
      const at = param.indexOf('=');
      if (at < 0 || param.slice(0, at).trim().toLowerCase() !== 'rel') continue;
      const raw = param.slice(at + 1).trim();
      const relations = raw.startsWith('"') ? raw.replace(/^"|"$/g, '') : raw;
      if (relations.toLowerCase().split(/\s+/).includes('next')) return true;
    }
  }
  return false;
}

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
      } else if (status !== 200) {
        // 204, 206 and the like are not the complete list this endpoint answers with.
        await budget.settle(response.body?.cancel?.()).catch(() => {});
        throw new AggregateError(`jobs API answered HTTP ${status}, not 200`);
      } else {
        const body = await budget.settle(response.json());
        if (body === null || typeof body !== 'object' || !Array.isArray(body.jobs) || !Number.isSafeInteger(body.total_count) || body.total_count < 0) {
          throw new AggregateError('jobs API answered a body without a jobs list and a non-negative integer total_count');
        }
        return { ...body, next: advertisesNext(response.headers?.get?.('link')) };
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
  const ids = new Set();
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await fetchPage({
      url: `${base}?per_page=${PER_PAGE}&page=${page}`, token, fetchFn, sleep, now, deadline, requestBudgetMs, totalBudgetMs,
    });
    if (total !== null && body.total_count !== total) throw new AggregateError(`jobs API: total_count changed between pages (${total}, then ${body.total_count})`);
    total = body.total_count;
    for (const job of body.jobs) {
      // A row is checked before anything is made of it: its id and run_attempt are what the verdict and the log print.
      if (job === null || typeof job !== 'object' || !Number.isSafeInteger(job.id) || job.id <= 0 || typeof job.name !== 'string'
        || job.run_id !== Number(runId) || !Number.isSafeInteger(job.run_attempt) || job.run_attempt <= 0 || typeof job.status !== 'string'
        || !(job.conclusion === null || typeof job.conclusion === 'string')) {
        throw new AggregateError('jobs API: a job row has no valid id, name, run_id of this run, run_attempt, status and conclusion');
      }
      if (ids.has(job.id)) throw new AggregateError(`jobs API: job id ${job.id} listed twice`);
      ids.add(job.id);
      jobs.push(job);
    }
    if (jobs.length === total) {
      if (body.next) throw new AggregateError('jobs API: a next page is advertised although total_count is met');
      return jobs;
    }
    if (jobs.length > total) throw new AggregateError(`jobs API: ${jobs.length} jobs listed for a total_count of ${total}`);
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
    else if (job.run_attempt !== Number(runAttempt)) verdict.reason = `run_attempt is ${job.run_attempt}, not ${runAttempt}`;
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
  const out = { write: (text) => stdout.write(clean(text)) };
  const err = { write: (text) => stderr.write(clean(text)) };
  const fail = (message) => {
    err.write(`${message}\n`);
    return 1;
  };
  for (const name of ['GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) {
    if (!env[name]) return fail(`${name} is not set`);
  }
  if (!/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ATTEMPT)) return fail('GITHUB_RUN_ATTEMPT is not a positive integer');
  if (!/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID)) return fail('GITHUB_RUN_ID is not a positive integer');
  let names;
  try {
    names = expectedLegNames(readFile(path.resolve(root, workflow)), jobId);
  } catch (error) {
    return fail(`cannot work out the legs of job "${jobId}" from ${workflow}: ${error.message}`);
  }
  if (!names.length) return fail(`job "${jobId}" expands to no legs`);
  out.write(`${names.length} legs expected of job "${jobId}", attempt ${env.GITHUB_RUN_ATTEMPT}; needs result: ${env.NEEDS_RESULT || '(not set)'}\n`);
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
  for (const verdict of verdicts) out.write(`${verdictLine(verdict)}\n`);
  const bad = verdicts.filter((verdict) => !verdict.ok);
  const needsOk = env.NEEDS_RESULT === 'success';
  if (!needsOk) err.write(`FAIL needs result of job "${jobId}" is ${env.NEEDS_RESULT ? `"${env.NEEDS_RESULT}"` : 'not set'}, not "success"\n`);
  if (bad.length) err.write(`FAIL ${bad.length} of ${verdicts.length} legs did not succeed: ${bad.map((verdict) => verdict.name).join('; ')}\n`);
  if (needsOk && !bad.length) {
    out.write(`all ${verdicts.length} legs succeeded in attempt ${env.GITHUB_RUN_ATTEMPT}\n`);
    return 0;
  }
  return 1;
}

// Run as a command, always: a variable inherited from the workflow must never turn the check into a no-op.
// Only a bare `node --test` sweep that picks this file up as a test (no arguments, under the test runner) skips it.
const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct && !(process.env.NODE_TEST_CONTEXT && process.argv.length <= 2)) process.exit(await main());
