import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  advertisesNext, expectedLegNames, fetchAttemptJobs, judgeLegs, main, verdictLine, MAX_ATTEMPTS, PER_PAGE,
} from './helpers/ci-aggregate.mjs';
import { repoRootFrom } from './helpers/ci-shards.mjs';

const ROOT = repoRootFrom();
const WORKFLOW_TEXT = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');
const HELPER = fileURLToPath(new URL('./helpers/ci-aggregate.mjs', import.meta.url));
const TOKEN = 'ghs_testtoken_0123456789';

const LINUX = expectedLegNames(WORKFLOW_TEXT, 'test');
const WINDOWS = expectedLegNames(WORKFLOW_TEXT, 'windows');

// A job as the attempt's jobs API lists it.
let nextId = 1000;
const job = (name, over = {}) => ({
  id: (nextId += 1), name, run_id: 9, run_attempt: 1, status: 'completed', conclusion: 'success', ...over,
});
const greenJobs = (names, over = {}) => names.map((name) => job(name, over));
// Aggregate jobs and other jobs of the run sit in the same list.
const noise = () => [job('Node 20.x (ubuntu-latest)', { status: 'in_progress', conclusion: null }), job('Windows suite', { status: 'in_progress', conclusion: null }), job('UI browser')];

test('the aggregate waits for the legs the workflow matrix expands to, with no list of its own', () => {
  assert.equal(LINUX.length, 10);
  assert.equal(WINDOWS.length, 20);
  assert.ok(LINUX.includes('Node 22.x (ubuntu-latest, loops)'));
  assert.ok(WINDOWS.includes('Node 20.x (windows-latest, study-b)'));
  assert.throws(() => expectedLegNames(WORKFLOW_TEXT, 'nope'), /not in the workflow/);
  // An exclude in the workflow shrinks the expectation by itself.
  const excluded = WORKFLOW_TEXT.replace('        partition:\n          - services\n          - loops\n          - mixed\n          - mixed-b\n          - rest\n', '        partition:\n          - services\n          - loops\n          - mixed\n          - mixed-b\n          - rest\n        exclude:\n          - node-version: 20.x\n            partition: loops\n');
  assert.notEqual(excluded, WORKFLOW_TEXT);
  assert.equal(expectedLegNames(excluded, 'test').length, 9);
});

test('every leg succeeded in this attempt: all ok, noise and other jobs ignored', () => {
  const verdicts = judgeLegs(LINUX, [...greenJobs(LINUX), ...noise()], 1);
  assert.equal(verdicts.length, LINUX.length);
  assert.ok(verdicts.every((verdict) => verdict.ok), JSON.stringify(verdicts));
});

test('a leg that is failed, cancelled, skipped, timed out, unfinished or never listed fails', () => {
  for (const [label, over, reason] of [
    ['failure', { conclusion: 'failure' }, /conclusion is failure/],
    ['cancelled before any runner (no steps)', { conclusion: 'cancelled', steps: [] }, /conclusion is cancelled/],
    ['skipped', { conclusion: 'skipped' }, /conclusion is skipped/],
    ['timed out', { conclusion: 'timed_out' }, /conclusion is timed_out/],
    ['neutral', { conclusion: 'neutral' }, /conclusion is neutral/],
    ['in progress', { status: 'in_progress', conclusion: null }, /status is in_progress/],
    ['queued', { status: 'queued', conclusion: null }, /status is queued/],
    ['success with no conclusion', { conclusion: null }, /conclusion is null/],
  ]) {
    const jobs = greenJobs(LINUX);
    jobs[3] = { ...jobs[3], ...over };
    const verdicts = judgeLegs(LINUX, jobs, 1);
    assert.deepEqual(verdicts.map((verdict) => verdict.ok), LINUX.map((_, index) => index !== 3), label);
    assert.match(verdicts[3].reason, reason, label);
  }
  const missing = judgeLegs(LINUX, greenJobs(LINUX).slice(1), 1);
  assert.equal(missing[0].ok, false);
  assert.match(missing[0].reason, /no job of this name/);
  assert.equal(missing.slice(1).every((verdict) => verdict.ok), true);
  assert.equal(judgeLegs(LINUX, [], 1).some((verdict) => verdict.ok), false);
});

test('two jobs of one name fail: an old success must not hide a newer failure', () => {
  const jobs = [...greenJobs(LINUX), job(LINUX[2], { id: 7, run_attempt: 2, conclusion: 'failure' })];
  const verdicts = judgeLegs(LINUX, jobs, 2);
  assert.equal(verdicts[2].ok, false);
  assert.match(verdicts[2].reason, /2 jobs of this name/);
  // The same pair in the other order and with the success last.
  const swapped = [job(LINUX[2], { id: 7, run_attempt: 2, conclusion: 'failure' }), ...greenJobs(LINUX)];
  assert.equal(judgeLegs(LINUX, swapped, 2)[2].ok, false);
});

test('a job that did not run in this attempt fails, and a re-run copy that carries the attempt passes', () => {
  // Measured: after a failed-only or partial re-run, a leg that did not run again is listed once, with
  // a new id and run_attempt = the current attempt.
  assert.equal(judgeLegs(LINUX, greenJobs(LINUX, { run_attempt: 4 }), 4).every((verdict) => verdict.ok), true);
  const stale = judgeLegs(LINUX, greenJobs(LINUX, { run_attempt: 1 }), 2);
  assert.equal(stale.some((verdict) => verdict.ok), false);
  assert.match(stale[0].reason, /run_attempt is 1, not 2/);
  // A run_attempt that is not the integer itself (a string, a boolean) is never the attempt.
  for (const odd of ['3', true, 3.5, null]) {
    assert.equal(judgeLegs(LINUX, greenJobs(LINUX, { run_attempt: odd }), 3).some((verdict) => verdict.ok), false, String(odd));
  }
});

test('windows legs are judged the same way', () => {
  assert.equal(judgeLegs(WINDOWS, greenJobs(WINDOWS), 1).every((verdict) => verdict.ok), true);
  const jobs = greenJobs(WINDOWS);
  jobs[WINDOWS.indexOf('Node 22.x (windows-latest, loop-b)')].conclusion = 'cancelled';
  const verdicts = judgeLegs(WINDOWS, jobs, 1);
  assert.deepEqual(verdicts.filter((verdict) => !verdict.ok).map((verdict) => verdict.name), ['Node 22.x (windows-latest, loop-b)']);
});

test('a verdict line names the leg, id, run_attempt, status and conclusion', () => {
  const [good, bad] = judgeLegs(LINUX.slice(0, 2), [job(LINUX[0]), job(LINUX[1], { conclusion: 'cancelled', id: 55, run_attempt: 3 })], 3);
  assert.equal(verdictLine({ ...good, ok: true, runAttempt: 3, reason: '' }).startsWith('ok   Node 20.x (ubuntu-latest, services) | id='), true);
  assert.equal(verdictLine(bad), `FAIL ${LINUX[1]} | id=55 run_attempt=3 status=completed conclusion=cancelled | conclusion is cancelled, not success`);
});

// ---- the jobs API ----

const response = (status, body) => ({
  status,
  json: async () => body,
  body: { cancel: async () => {} },
});
const page = (jobs, total = jobs.length) => response(200, { total_count: total, jobs });

function scriptedFetch(steps) {
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, options });
    const step = steps[Math.min(calls.length, steps.length) - 1];
    if (typeof step === 'function') return step(url, options);
    return step;
  };
  return { calls, fetchFn };
}
const noSleep = () => {
  const waits = [];
  return { waits, sleep: async (ms) => { waits.push(ms); } };
};
const fetchJobs = (fetchFn, extra = {}) => fetchAttemptJobs({
  repository: 'o/r', runId: '9', runAttempt: '2', token: TOKEN, fetchFn, ...extra,
});

test('the jobs of the aggregate\'s own attempt are read with the token and every page up to total_count', async () => {
  const all = Array.from({ length: 150 }, (_, index) => job(`leg ${index}`, { id: index + 1 }));
  const { calls, fetchFn } = scriptedFetch([
    (url) => page(all.slice(0, PER_PAGE), 150),
    (url) => page(all.slice(PER_PAGE), 150),
  ]);
  const jobs = await fetchJobs(fetchFn);
  assert.equal(jobs.length, 150);
  assert.deepEqual(calls.map((call) => call.url), [
    `https://api.github.com/repos/o/r/actions/runs/9/attempts/2/jobs?per_page=${PER_PAGE}&page=1`,
    `https://api.github.com/repos/o/r/actions/runs/9/attempts/2/jobs?per_page=${PER_PAGE}&page=2`,
  ]);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(calls[0].options.signal);
});

test('fewer jobs than total_count, or an empty page before it, is a failure', async () => {
  await assert.rejects(fetchJobs(scriptedFetch([page([job('a')], 5), page([], 5)]).fetchFn), /fewer jobs were listed/);
});

test('a body that contradicts itself fails: bad counts, changing counts, odd rows, repeated ids', async () => {
  const six = LINUX.map((name) => job(name));
  const fails = (steps, pattern, label) => assert.rejects(fetchJobs(scriptedFetch(steps).fetchFn, { sleep: noSleep().sleep }), pattern, label);
  await fails([page(six, -1)], /body without a jobs list/, 'negative total');
  await fails([page(six, 1.5)], /body without a jobs list/, 'fractional total');
  await fails([page(six, 2 ** 60)], /body without a jobs list/, 'unsafe total');
  await fails([page(six, 0)], /10 jobs listed for a total_count of 0/, 'zero total');
  await fails([page(six, 3)], /10 jobs listed for a total_count of 3/, 'more rows than total');
  await fails([page(six, 11), page([], 7), page([job('x')], 7)], /total_count changed between pages/, 'total changes');
  await fails([page(six, 11), page([], 11)], /fewer jobs were listed/, 'empty page before the total');
  await fails([page([...six, six[0]], 11)], /listed twice/, 'repeated id');
  for (const [label, row] of [
    ['run_attempt true', job('a', { run_attempt: true })], ['run_attempt string', job('a', { run_attempt: '1' })], ['run_attempt zero', job('a', { run_attempt: 0 })],
    ['no id', { ...job('a'), id: undefined }], ['string id', job('a', { id: '7' })], ['token as id', job('a', { id: TOKEN })], ['negative id', job('a', { id: -3 })],
    ['row of another run', job('a', { run_id: 8 })], ['no run_id', { ...job('a'), run_id: undefined }], ['string run_id', job('a', { run_id: '9' })],
    ['no name', { ...job('a'), name: undefined }], ['no status', { ...job('a'), status: undefined }], ['numeric conclusion', job('a', { conclusion: 1 })], ['null row', null],
  ]) {
    await fails([page([row])], /no valid id, name, run_id of this run, run_attempt, status and conclusion/, label);
  }
  // total_count and rows that agree pass, with a null conclusion for an unfinished job.
  assert.equal((await fetchJobs(scriptedFetch([page([job('a', { status: 'in_progress', conclusion: null })])]).fetchFn)).length, 1);
});

test('only a complete 200 answer counts: 206 and others fail, and an advertised next page contradicts a met total', async () => {
  const six = LINUX.map((name) => job(name));
  const withHeaders = (status, link) => ({ ...response(status, { total_count: six.length, jobs: six }), headers: { get: (name) => (name.toLowerCase() === 'link' && link ? link : null) } });
  for (const status of [201, 204, 206, 300]) {
    await assert.rejects(fetchJobs(scriptedFetch([withHeaders(status)]).fetchFn, { sleep: noSleep().sleep }), /not 200|HTTP/, String(status));
  }
  await assert.rejects(fetchJobs(scriptedFetch([withHeaders(200, '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"')]).fetchFn, { sleep: noSleep().sleep }), /next page is advertised/);
  for (const link of ['<https://api.github.com/x?page=2>; rel="last next"', '<https://api.github.com/x?page=2>; rel = "next"', '<https://api.github.com/x?page=2>; REL=NEXT', '<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=2>; rel="next"']) {
    await assert.rejects(fetchJobs(scriptedFetch([withHeaders(200, link)]).fetchFn, { sleep: noSleep().sleep }), /next page is advertised/, link);
  }
  assert.equal((await fetchJobs(scriptedFetch([withHeaders(200, '<https://api.github.com/x?page=1>; rel="prev"')]).fetchFn)).length, six.length);
  // Only a parameter named rel counts: quoted text of another parameter or of the URI does not.
  for (const [link, expected] of [
    ['<u>; title="rel="; rel="next"', true], ['<u>; title="rel=next"; rel="prev"', false], ['<u?rel=next>; rel="prev"', false],
    ['<a>; rel="prev", <b>; title="x, y"; rel="next"', true], ['<u>; title="a\\"; rel=next"; rel="prev"', false], ['<u>; rel=next', true], ['<u>; rel="first prev"', false],
  ]) assert.equal(advertisesNext(link), expected, link);
  assert.equal(advertisesNext('<u>; rel="first prev"'), false);
  assert.equal(advertisesNext(null), false);
  assert.equal((await fetchJobs(scriptedFetch([withHeaders(200)]).fetchFn)).length, six.length);
});

test('a transient failure is retried a bounded number of times; the sleeps are the retry delays', async () => {
  for (const [label, first] of [
    ['502', response(502, {})],
    ['429', response(429, {})],
    ['network error', () => { throw new TypeError('fetch failed'); }],
  ]) {
    const { waits, sleep } = noSleep();
    const { calls, fetchFn } = scriptedFetch([first, first, page([job('a')])]);
    const jobs = await fetchJobs(fetchFn, { sleep });
    assert.equal(jobs.length, 1, label);
    assert.equal(calls.length, 3, label);
    assert.deepEqual(waits, [2000, 5000], label);
  }
});

test('a failure that outlasts the retries fails the read (fail-closed)', async () => {
  const { waits, sleep } = noSleep();
  const { calls, fetchFn } = scriptedFetch([response(503, {})]);
  await assert.rejects(fetchJobs(fetchFn, { sleep }), /still failing after 3 attempts \(HTTP 503\)/);
  assert.equal(calls.length, MAX_ATTEMPTS);
  assert.equal(waits.length, MAX_ATTEMPTS - 1);
});

test('a request that never answers is ended at its budget and retried, never waited for', async () => {
  const { sleep } = noSleep();
  const hang = () => new Promise(() => {});
  const { calls, fetchFn } = scriptedFetch([hang]);
  const started = Date.now();
  await assert.rejects(fetchJobs(fetchFn, { sleep, requestBudgetMs: 30 }), /no answer in 0\.03s/);
  assert.equal(calls.length, MAX_ATTEMPTS);
  assert.ok(Date.now() - started < 5000);
  // A body that never ends is the same stall one step later.
  const stuckBody = () => ({ status: 200, body: { cancel: async () => {} }, json: () => new Promise(() => {}) });
  await assert.rejects(fetchJobs(scriptedFetch([stuckBody]).fetchFn, { sleep, requestBudgetMs: 30 }), /no answer in/);
});

test('the total budget ends the retries', async () => {
  let clock = 0;
  const { waits } = noSleep();
  const { calls, fetchFn } = scriptedFetch([response(500, {})]);
  const sleep = async (ms) => { waits.push(ms); clock += 100_000; };
  await assert.rejects(fetchJobs(fetchFn, { sleep, now: () => clock }), /budget ran out/);
  assert.equal(calls.length, 2);
});

test('an answer that is not 2xx or 5xx or 429 fails at once, and a malformed body fails', async () => {
  for (const status of [401, 403, 404]) {
    const { calls, fetchFn } = scriptedFetch([response(status, {})]);
    await assert.rejects(fetchJobs(fetchFn, { sleep: noSleep().sleep }), new RegExp(`HTTP ${status}`));
    assert.equal(calls.length, 1, String(status));
  }
  for (const body of [null, {}, { jobs: [] }, { total_count: 1 }, { total_count: 'x', jobs: [] }, { total_count: 0, jobs: {} }]) {
    await assert.rejects(fetchJobs(scriptedFetch([response(200, body)]).fetchFn, { sleep: noSleep().sleep }), /body without a jobs list/);
  }
});

// ---- main ----

function runMain(over = {}) {
  const out = [];
  const err = [];
  const env = {
    NEEDS_RESULT: 'success', GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1', ...over.env,
  };
  const fetchFn = over.fetchFn ?? scriptedFetch([page(greenJobs(LINUX))]).fetchFn;
  return main(over.argv ?? ['test'], {
    env, root: ROOT, fetchFn, sleep: noSleep().sleep, readFile: over.readFile, stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) },
  }).then((code) => ({ code, out: out.join(''), err: err.join('') }));
}

test('main passes only when needs is success and every leg is ok, and logs a line per leg', async () => {
  const green = await runMain({ fetchFn: scriptedFetch([page([...greenJobs(LINUX), ...noise()])]).fetchFn });
  assert.equal(green.code, 0, green.err);
  assert.equal(green.out.split('\n').filter((line) => line.startsWith('ok   ')).length, LINUX.length);
  for (const name of LINUX) assert.ok(green.out.includes(`${name} | id=`), name);
  assert.match(green.out, /10 legs expected of job "test", attempt 1; needs result: success/);
  assert.match(green.out, /all 10 legs succeeded in attempt 1/);
});

test('main fails when one leg was cancelled although needs says success', async () => {
  const jobs = greenJobs(LINUX);
  jobs[1].conclusion = 'cancelled';
  const run = await runMain({ fetchFn: scriptedFetch([page(jobs)]).fetchFn });
  assert.equal(run.code, 1);
  assert.match(run.out, /FAIL Node 20\.x \(ubuntu-latest, loops\) \| id=\d+ run_attempt=1 status=completed conclusion=cancelled/);
  assert.match(run.err, /1 of 10 legs did not succeed: Node 20\.x \(ubuntu-latest, loops\)/);
});

test('main fails when a leg is missing from the list', async () => {
  const run = await runMain({ fetchFn: scriptedFetch([page(greenJobs(LINUX).slice(2))]).fetchFn });
  assert.equal(run.code, 1);
  assert.match(run.out, /FAIL Node 20\.x \(ubuntu-latest, services\) .* no job of this name/);
});

test('main fails when needs is not success, even if the jobs API shows every leg green', async () => {
  for (const needs of ['failure', 'cancelled', 'skipped', '', undefined]) {
    const run = await runMain({ env: { NEEDS_RESULT: needs } });
    assert.equal(run.code, 1, String(needs));
    assert.match(run.err, /needs result of job "test" is/);
  }
});

test('main fails when the API cannot be read, and the token is never printed', async () => {
  for (const fetchFn of [
    scriptedFetch([response(500, {})]).fetchFn,
    scriptedFetch([response(404, {})]).fetchFn,
    scriptedFetch([() => { throw new Error(`boom with ${TOKEN} inside`); }]).fetchFn,
  ]) {
    const run = await main(['test'], {
      env: { NEEDS_RESULT: 'success', GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1' },
      root: ROOT,
      fetchFn,
      sleep: async () => {},
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      now: Date.now,
    });
    assert.equal(run, 1);
  }
});

test('main keeps the token out of its messages', async () => {
  const run = await runMain({ fetchFn: scriptedFetch([() => { throw new Error(`boom with ${TOKEN} inside`); }]).fetchFn });
  assert.equal(run.code, 1);
  assert.ok(!run.out.includes(TOKEN) && !run.err.includes(TOKEN));
  assert.match(run.err, /boom with \*\*\* inside/);
});

test('main fails on an unreadable or unsupported workflow, an unknown job and missing environment, and a bad command line is 2', async () => {
  const unsupported = await runMain({ readFile: () => 'jobs:\n  test:\n    name: &x t\n' });
  assert.equal(unsupported.code, 1);
  assert.match(unsupported.err, /cannot work out the legs of job "test"/);
  const unknown = await runMain({ argv: ['nope'] });
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /not in the workflow/);
  const noMatrix = await runMain({ readFile: () => 'jobs:\n  test:\n    name: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: []\n' });
  assert.equal(noMatrix.code, 1);
  const unreadable = await runMain({ readFile: () => { throw new Error('ENOENT'); } });
  assert.equal(unreadable.code, 1);
  assert.equal((await runMain({ env: { GITHUB_TOKEN: '' } })).code, 1);
  assert.equal((await runMain({ argv: [] })).code, 2);
  assert.equal((await runMain({ argv: ['test', 'windows'] })).code, 2);
  assert.equal((await runMain({ argv: ['--workflow'] })).code, 2);
});

test('main names the windows legs for the windows job id', async () => {
  const run = await runMain({ argv: ['windows'], fetchFn: scriptedFetch([page(greenJobs(WINDOWS))]).fetchFn });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /20 legs expected of job "windows"/);
});

// ---- the command line, against a local server ----

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function withoutTestContext(source) {
  const env = { ...source };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

async function runCli(t, handler, env = {}) {
  const requests = [];
  const server = await serve((req, res) => { requests.push({ url: req.url, auth: req.headers.authorization }); handler(req, res); });
  t.after(() => server.close());
  const child = spawn(process.execPath, [HELPER, 'test'], {
    cwd: ROOT,
    env: {
      ...withoutTestContext(process.env),
      NEEDS_RESULT: 'success',
      GITHUB_TOKEN: TOKEN,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_RUN_ID: '9',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      ...env,
    },
  });
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  const killer = setTimeout(() => child.kill('SIGTERM'), 60_000);
  const code = await new Promise((resolve) => child.on('close', (status, signal) => resolve(signal ? `signal ${signal}` : status)));
  clearTimeout(killer);
  return { code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString(), requests };
}

const sendJobs = (jobs) => (req, res) => {
  const body = JSON.stringify({ total_count: jobs.length, jobs });
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

test('the command line exits 0 for every green leg and 1 when one was cancelled, ending on its own', async (t) => {
  const green = await runCli(t, sendJobs(greenJobs(LINUX)));
  assert.equal(green.code, 0, green.err);
  assert.match(green.out, /all 10 legs succeeded/);
  assert.deepEqual(green.requests.map((request) => request.url), [`/repos/o/r/actions/runs/9/attempts/1/jobs?per_page=${PER_PAGE}&page=1`]);
  assert.equal(green.requests[0].auth, `Bearer ${TOKEN}`);
  const jobs = greenJobs(LINUX);
  const target = LINUX.indexOf('Node 22.x (ubuntu-latest, loops)');
  assert.ok(target >= 0);
  jobs[target] = { ...jobs[target], conclusion: 'cancelled' };
  const cancelled = await runCli(t, sendJobs(jobs));
  assert.equal(cancelled.code, 1);
  assert.match(cancelled.out, /FAIL Node 22\.x \(ubuntu-latest, loops\) .* conclusion=cancelled/);
  assert.ok(!cancelled.out.includes(TOKEN) && !cancelled.err.includes(TOKEN));
});

test('the command line fails when the server answers 404', async (t) => {
  const notFound = await runCli(t, (req, res) => { res.writeHead(404); res.end('{}'); });
  assert.equal(notFound.code, 1);
  assert.match(notFound.err, /HTTP 404/);
  assert.equal(notFound.requests.length, 1);
});

test('an inherited NODE_TEST_CONTEXT does not turn the command into a no-op: it still runs and fails without its inputs', async (t) => {
  // No server: the command stops on its inputs before it asks anything.
  const bare = spawnSync(process.execPath, [HELPER, 'test'], { cwd: ROOT, env: { PATH: process.env.PATH, NODE_TEST_CONTEXT: 'child-v8' }, encoding: 'utf8' });
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /GITHUB_TOKEN is not set/);
  const failing = await runCli(t, sendJobs(greenJobs(LINUX)), { NODE_TEST_CONTEXT: 'child-v8', NEEDS_RESULT: 'failure' });
  assert.equal(failing.code, 1);
  assert.match(failing.err, /needs result of job "test" is "failure"/);
  const green = await runCli(t, sendJobs(greenJobs(LINUX)), { NODE_TEST_CONTEXT: 'child-v8' });
  assert.equal(green.code, 0, green.err);
});

test('a bare test sweep that picks the helper up as a test file (no arguments) does not run it', () => {
  const child = spawnSync(process.execPath, [HELPER], { cwd: ROOT, env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' }, encoding: 'utf8' });
  assert.equal(child.status, 0);
  assert.equal(`${child.stdout}${child.stderr}`, '');
});

test('the run id and attempt must be positive integers, and every output path hides the token', async () => {
  for (const [name, value] of [['GITHUB_RUN_ATTEMPT', '1.5'], ['GITHUB_RUN_ATTEMPT', '0'], ['GITHUB_RUN_ID', 'abc'], ['GITHUB_RUN_ID', '9/../x']]) {
    const run = await runMain({ env: { [name]: value } });
    assert.equal(run.code, 1, `${name}=${value}`);
  }
  // A string the API sends back that happens to hold the token is hidden in the log and the messages.
  const jobs = greenJobs(LINUX);
  jobs[0] = { ...jobs[0], status: `x${TOKEN}y`, conclusion: null };
  const run = await runMain({ fetchFn: scriptedFetch([page(jobs)]).fetchFn });
  assert.equal(run.code, 1);
  assert.ok(!run.out.includes(TOKEN) && !run.err.includes(TOKEN), 'token leaked');
  assert.match(run.out, /status is x\*\*\*y/);
});
