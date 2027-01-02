import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const GATE = 'platform-learning-runtime.test.js';
// The workflow runs these in their own steps before the shard or partition run
// (Windows rest, every Linux partition), so no shard or partition lists them.
export const RELAY_GATE = ['relay-access.test.js', 'relay-proxy.test.js', 'relay-proxy-live.test.js'];
export const PRE_RUN = [GATE, ...RELAY_GATE];
// A test file no NAMED list claims goes to one of these shards, chosen by the
// SHA-256 of its basename: weight is the share of the hash range, in key order.
// A file's shard depends only on its name, so a new file never moves another.
// The weights follow each shard's free minutes under a 20-minute Windows job
// (#317: about 15, 10, 8 and 18), rounded so rest, which also runs the pre-steps
// and has grown fastest, gets no more than learning-a. Pin a heavy new file in NAMED.
export const SPREAD = { 'learning-a': 3, 'study-b': 2, 'learning-b': 2, rest: 3 };
// #394 re-measured 11 runs that include PR 389 (the test.yml header has every shard's
// median/max): the max test time reached 40.5 min in study-b, 36.8 in learning-a and
// 35.7 in Linux services (Node 20). Moved then, with Windows Node 20 median/max minutes:
// study-service-recovery (5.2/6.2) and mutex-release (4.9/5.8) from study-b to recovery,
// game-loop-body-deadline (5.1/5.3) from learning-a to loop-b, timed-levels-loop
// (2.0/2.2) from learning-a to study-a. Summed per run, every shard's max is then
// 29.4 or less, except loop: game-loop.test.js alone, 34.6 once on a slow runner.
// #514 added a tenth Windows shard, loop-c, when the flop service files put loop-b, study-a and learning-a over 35 min;
// the notes below give its moves with Windows Node 20 median/max minutes over the 17 runs listed in the header of
// test.yml (#514). Pin a heavy new file in the NAMED shard with the lowest max in the test.yml header table, check the
// max of the Linux partition LINUX_NAMED_PARTITION (ci-linux-partitions.mjs) gives that shard, and keep rest light for
// new unnamed files.
export const NAMED = {
  // #470 emptied study-a of four files that took it to 29.4 / 36 min once table-display-contract (#397, about 8 min) joined:
  // participant-api (10.9 / 13.4 min on Windows) went to loop-b, study-service to learning-a, policy-loop and timed-levels-loop
  // (1.6 / 2.1 min each) to study-c. lobby-engine-fault came here from loop (12.0 / 14.9 min; #383).
  // table-display-contract (#397): the table page on the recorded relay and two 1,000-seed sweeps, 6.9 / 8.9 min on
  // Windows Node 20 / 22 and 6.8 / 6.0 on Linux (PR 463's run 50232281251); #470 kept its place here and #514 moved it
  // to loop-c. #479 moved the sweeps to table-display-sweeps in study-c. game-loop-publish-rejection (1.3 / 1.4) came from the hashed files.
  // lab-solver-policy (#487 PR-B1): a bot's policy turned into a lock on worker threads, every persona against the policy
  // asked as the game loop asks it: 3.8 / 4.5 min on Windows Node 20 / 22 and 4.6 / 4.5 on Linux in its PR's first run
  // (51247111091, in recovery). Pinned by the test.yml rule in the shard with the lowest max of the #514 table (study-a,
  // 27.4 / 24.0): 31.2 / 28.5 with it. On Linux study-a is in services (25.9 / 26.8 max).
  // lab-preflop-service (#498 PR-B2b: the preflop lab's service in prize money, admissions and real solve children) grew to
  // 1.7 / 1.3 min on Windows Node 20 / 22 and 1.4 / 1.1 on Linux in its PR's run 52105376608. Hashed, it was in Windows rest,
  // which ran its tests 34.8 / 33.7 min there (main's push run 52098761977: 30.8 / 31.2). Its PR pinned it in recovery, and so did
  // #521 PR-B its twelve files: with both recovery would be at 31.6 / 37.0 | 31.6 / 36.8 (Windows Node 20 | 22, median / max of the
  // jobs of the eleven runs before the two met). Here, where the #514 table sends the next heavy file: 27.5 / 35.4 | 24.5 / 29.0;
  // on Linux study-a is in rest (29.1 / 24.9 at most in those runs).
  'study-a': ['app-command-store.test.js', 'lobby-engine-fault.test.js', 'game-loop-publish-rejection.test.js', 'lab-solver-policy.test.js', 'lab-preflop-service.test.js'],
  // owned-release-delete-pending alone is 19.5 / 20.8 min on Windows (median / max over four runs, #489). policy-v3-gates and
  // game-loop-identity-changed (3.0 and 3.5 min, #470 pinned them here from rest) left it for loop-b and loop at #489:
  // study-b ran 36.4 / 37.3 min on Node 20, over the 35 minute line.
  'study-b': ['room-manager.test.js', 'session-summary.test.js', 'session-summary-api.test.js', 'final-summary.test.js', 'owned-release-delete-pending.test.js'],
  'learning-a': ['learning-integration.test.js', 'mistake-bank.test.js', 'publish.test.js', 'multi-human-engine.test.js', 'study-service.test.js'],
  // upper-background-resolve: 6.4 min on Windows, the heaviest unnamed file at #317 (it put learning-a at 29.7).
  'learning-b': ['learning-integration-session.test.js', 'action-receipts.test.js', 'drill-generator.test.js', 'drill-cli.test.js', 'coach-prospective-input.test.js', 'upper-background-resolve.test.js'],
  // #397 records the real relay: 11.4-12.6 / 8.6-8.9 min on Windows and 9.6 / 6.2 on Linux in the first two
  // runs of its PR, which put study-a at 37.1-39.8 min on Node 20. Moved from study-a to loop, the lowest
  // shard in those runs (17.5 / 13.2 min). #470 moved lobby-engine-fault on to study-a (8.7 / 5.2 min on Windows at #383,
  // 12.0 median over the runs behind #470) and gave loop the solver kernel and lab-trainer-log instead.
  // lab-trainer-log (8.8 / 6.0 min on Windows / Linux) was hashed into learning-a; solver-kernel (#412) came from recovery.
  // game-loop-identity-changed (3.5 / 3.9 min on Windows) came from study-b (#489).
  // lab-analysis-service: the tournament analysis (#545) over the lab's service, a few whole solves in it: 1.9 / 3.6 min on Windows
  // Node 20 / 22 and 1.5 / 1.8 on Linux. It came from loop-b at #502. Over the PR's run 52049680240 and six of main (52049443347,
  // 52022992292, 52007081111, 51994046688, 51965747416, 51953038624), Windows median/max minutes, Node 20 | Node 22: loop-b 30.5/35.8 |
  // 33.1/39.1 with it and the hot loops' files, and 27.2/32.5 | 27.7/33.5 without; loop 27.7/33.6 | 28.7/33.2 with it; recovery
  // 28.5/30.3 | 24.6/32.1 with the hot loops' files. Of the four Linux partitions of then, loops is at most 31.2 and mixed 30.5; since
  // #550 loop is in mixed-b and recovery in services.
  // study-lock-permission (#418): study service starts and a real deny entry on Windows; 2.0 / 3.0 min on Windows Node 22 / 20 in
  // its PR's first green run (the file hashed into learning-b, which ran 37 min on Node 20 there). #489 pinned it in study-b,
  // #520 moved it to learning-a (the table at the top of test.yml) and #479 here, as learning-a reached 36.2 job minutes on
  // Node 20 (run 52897843078); on Linux it is in mixed-b.
  loop: ['game-loop.test.js', 'solver-kernel.test.js', 'lab-trainer-log.test.js', 'game-loop-identity-changed.test.js', 'lab-analysis-service.test.js',
    'study-lock-permission.test.js'],
  // game-loop-finalize (13.7 / 14.6 min on Windows) went to study-c; participant-api joined (#470).
  // lab-solver-differential (#445) was the room #470 kept here and took loop-b to 28.3 / 29.1 min on Node 20 and 35.4 once on
  // Node 22 (#489, four runs); it joined the other lab files in study-c. policy-v3-gates (3.0 / 4.2 min) came from study-b.
  // lab-flop-service and lab-flop-child (#445 PR-B2: the lab's flop answers through the drill lock in every state of the lab, and a
  // flop solved in a real solver child) took 5.6 / 5.7 and 0.4 / 0.4 min on Windows Node 22 / 20 and 1.7 / 1.1 and 0.3 / 0.2 on Linux
  // in their PR's run 51205853249. Over seven runs (50806190844, 50868347614, 51038161709, 51068388379, 51069310592, 51202300447,
  // 51205853249) no shard keeps its max at 33 min or less with them; loop-b is the lowest whose median stays at 33 or less on both
  // Node versions: 32.3 / 39.3 min (median / max) on Node 20 and 31.2 / 38.0 on Node 22 with them, against 26.1 / 33.2 and
  // 25.2 / 32.0 without. That filled loop-b (36.1 / 39.2 on Node 20 over the #514 runs), so #514 moved participant-api to
  // loop-c. lab-page (2.2 / 2.7, hashed) and server-security-gates (1.8 / 2.5, from recovery) came here into the room left.
  // study-restart (#446: a study service restarted for its code, with real service processes): 2.5 / 2.4 min on Windows Node 20 / 22 and
  // 0.35 on Linux in its PR's run 52236330995, where the hash had it in learning-b and that shard took 36.2 on Node 20. Its other heavy
  // file, study-version-service (1.7 / 2.0; 0.1 on Linux), was in rest, which has the highest median of all. Over the first attempts of
  // the sixteen runs from 52098761977 to 52236330995 (without those of #521 PR-B), moved to this layout, restart in loop-c and version-service in study-c leave the fewest
  // job minutes over the 35 minute line of all the pairs of shards. Job minutes with them, Windows Node 20 | 22, median/max:
  // loop-c 33.5/37.0 | 28.2/36.1, study-c 29.5/36.1 | 32.7/34.6. recovery, with the three-player files, would be at 33.5/40.4 |
  // 34.9/38.5 with both. On Linux loop-c is in services (27.8/32.4 | 26.4/30.8 with the three-player files) and study-c in loops
  // (22.2/24.3 | 19.6/23.1).
  // #520 moved study-restart from loop-c, which was still at 35.2 with the pooled directories, to loop-b.
  'loop-b': ['game-loop-multiplayer.test.js', 'pace-loop.test.js', 'jev-loop.test.js', 'jev-session.test.js', 'game-loop-body-deadline.test.js', 'policy-v3-gates.test.js',
    'lab-flop-service.test.js', 'lab-flop-child.test.js', 'lab-page.test.js', 'server-security-gates.test.js', 'study-restart.test.js',
    // solver-threeway-reference (#521) came from recovery at #523: 0.78 / 0.81 min on Windows Node 20 / 22 in run 52988220392, and about
    // twice that with the spots that have a side pot. Job minutes over fourteen green runs up to that one, 11 or 12 jobs each, Windows
    // Node 20 | 22, median / max: recovery 29.5 / 37.2 | 29.2 / 35.9, study-c 30.5 / 34.8 | 27.0 / 34.2, loop-b 25.8 / 28.9 | 22.5 / 30.2.
    // With 1.6 min more study-c would be at 32.1 / 36.4 | 28.6 / 35.8 and loop-b is at 27.4 / 30.5 | 24.1 / 31.8 (calibrate-eqr,
    // which left loop-b at #611, is still in these). On Linux it is in mixed, 21.1 / 24.6 | 22.2 / 26.5 without it.
    'solver-threeway-reference.test.js',
    // library-batch and library-child (#577): a bundle that is solved, one of them in a real solver child; 1.2 and 1.5 min at most on
    // Windows and 1.1 and 1.4 on Linux over the six runs named at library-service in study-c. They came from learning-b (the hash),
    // whose tests took 33.6 min on Windows Node 20 in run 53103405539. On Linux they are in mixed.
    'library-batch.test.js', 'library-child.test.js',
    // library-report-truth (#640): two flops solved to hold a report's values to the exact ones, 1 min on a fast Mac. The hash
    // would put it in study-b; this shard had the lowest Windows max of the fourteen runs above (28.9 / 30.2).
    'library-report-truth.test.js'],
  // The tenth Windows shard (#514): participant-api (11.7 / 13.3, from loop-b), table-display-contract (7.9 / 9.1, from
  // study-a), retained-session-resume (3.8 / 4.6, hashed) and timed-levels-loop (2.0 / 2.3, from study-c). On Linux, services.
  'loop-c': ['participant-api.test.js', 'retained-session-resume.test.js', 'table-display-contract.test.js', 'timed-levels-loop.test.js',
    // the deep preflop solver (#498): real worker threads and whole solves, 1.2 / 0.65 min together on Windows Node 20 / 22
    // and about 1.0 on Linux in its PR's run 51239588381 (then in study-c). #514's table sends the next heavy file to study-a,
    // then loop-c (28.6 max on Node 20; Linux services, 26.8); #498 keeps out of study-a, so loop-c.
    'preflop-solver-eqr.test.js', 'preflop-solver-lowrank.test.js', 'preflop-solver-model.test.js', 'preflop-solver-oracle.test.js',
    'preflop-solver-p2.test.js', 'preflop-solver-real.test.js', 'preflop-solver-runner.test.js', 'preflop-solver-settle.test.js', 'preflop-solver-solve.test.js',
    'preflop-solver-split.test.js', 'preflop-solver-tree.test.js',
    // lab-solver-match (#487 PR-B1): engine matches of a bot against the hero's best answer, 1.5 / 1.1 min on Windows Node 20 / 22
    // and 1.3 / 1.0 on Linux in its PR's first run (51247111091, in study-c). With lab-solver-policy in study-a, loop-c has the
    // lowest max of the table over #514's runs, main's 51448573045 and #498's 51468517806 (29.7 / 29.9 with the preflop
    // solver's files): 31.2 / 31.4 with it. On Linux it is in services with lab-solver-policy: 32.9 / 33.6 with both files.
    'lab-solver-match.test.js'],
  // study-lock-followups (#388, #393): several study service starts.
  // fold-resume-sweep-depth (#396): 0.75 / 0.72 min on Windows Node 20 / 22 (first CI run of its PR); unnamed, its hash sends it to study-b. Pinned in the same shard for the same reason.
  // solver-kernel-workers (#412): split solves on up to four worker threads. Pinned in the same shard for the same
  // reason; the lighter solver-kernel-* files spread by name. solver-kernel itself moved to loop at #470.
  // server-security-gates left for loop-b at #514.
  recovery: ['app-recovery-exit.test.js', 'release-verifier.test.js', 'relay-seat-scoping.test.js', 'study-service-recovery.test.js', 'mutex-release.test.js', 'study-lock-followups.test.js', 'fold-resume-sweep-depth.test.js', 'solver-kernel-workers.test.js',
    // The flop's hot loops in WebAssembly (#502), on up to five worker threads: 1.5 / 1.8 min together on Windows Node 20 / 22 and
    // 1.5 / 1.9 on Linux. The Windows shard with the lowest max over the seven runs named at loop; on Linux it is in services.
    'solver-hot-workers.test.js', 'solver-kernel-hot.test.js',
    // the three-player solver and its lab service (#521): 3.0 / 3.3 min together on Windows Node 20 / 22 and 1.4 / 2.4 on Linux in its PR's
    // run 52066351456, no file over a minute. Nine of them were in loop-b, 37.3 / 34.9 at most in the #550 table and still 34.9 on Node 20 in
    // that run without them; recovery has the lowest Windows max of the table, 29.2 / 28.7, and is at 32.2 / 32.0 with all twelve. On Linux
    // it is in services, which goes from 26.2 / 26.2 to 27.6 / 28.6. The hot loops' files above came the same day: with them and these
    // twelve recovery is about 31.5 / 33.3 | 27.9 / 35.4 (Windows Node 20 | 22, median / max) over the runs named at loop, and loop-b would
    // be about 28.9 / 34.2 | 29.9 / 35.7 with these in it.
    // solver-threeway-reference left for loop-b at #523.
    'lab-solver-threeway.test.js', 'lab-threeway-job.test.js', 'lab-threeway-service.test.js', 'solver-threeway-headsup.test.js', 'solver-threeway-limits.test.js', 'solver-threeway-oracle.test.js',
    'solver-threeway-presets.test.js', 'solver-threeway-properties.test.js', 'solver-threeway-solution.test.js', 'solver-threeway-spot.test.js',
    'solver-threeway-terminals.test.js'],
  // The ninth Windows shard (#470), filled with room for the files that are about to land. lab-service was hashed into
  // study-b (2.5 min on Windows). lab-solver-process (#445): the solver child's relay and lifetime with real processes,
  // 1.7 / 1.8 min on Windows Node 20 / 22 and 1.4 / 1.5 on Linux in its PR's run 50255218647 (attempt 1, in study-a).
  // lab-turn-river-golden (#445 PR-B): the lab's turn and river program, with a real solver child (twice: once with the
  // kernel's query primitives made to throw, in its main thread and its solver threads) and with its job in the test's
  // process (18 s on the dev machine). solver-kernel-query (#445 PR-B): queries of solves on up to five worker threads
  // (33 s on the dev machine). Both are new and run worker threads or a child: pinned with the
  // other lab files in the shard with the lowest Windows max of the #470 table (study-c, 28.0 min; loops on Linux).
  // lab-solver-differential (#445: the lab's solver child against main's worker, with real processes) came from loop-b at #489:
  // 5.6 / 7.0 min on Windows (median / max over four runs) and 2.3 / 3.4 on Linux in its PR's first run.
  // timed-levels-loop left for loop-c at #514.
  'study-c': ['game-loop-finalize.test.js', 'lab-service.test.js', 'policy-loop.test.js', 'lab-solver-process.test.js',
    'lab-turn-river-golden.test.js', 'solver-kernel-query.test.js', 'lab-solver-differential.test.js',
    // study-version-service (#446): the numbers are at study-restart in loop-c.
    'study-version-service.test.js',
    // table-display-sweeps (#479): the two 1,000-seed sweeps of table-display-contract, on worker threads, apart from it:
    // in loop-c the two were one file in the ubuntu services job, 34.8 job minutes on Node 20; on Linux this is in loops.
    'table-display-sweeps.test.js',
    // the precomputed library in the lab (#577): its service, a study service with it in a process of its own, and its tab. About a
    // minute each on Windows, reckoned from 0.3 to 0.4 on the dev machine until a run has timed them. Test minutes at most with them
    // over six green runs (53064378788, 53068787059, 53078993679, 53085429869, 53092948399, 53103405539), Windows Node 20 | 22:
    // study-c 31.9 | 31.6, loop-b 31.5 | 32.2, learning-b 31.0 | 28.6, study-b 31.1 | 29.4, rest 30.1 | 28.8, and loop, which has none of
    // them, 32.2 | 29.8. Left to the hash, learning-b is at 33.7 and rest at 32.0. On Linux this shard is in loops, 29.9 | 29.3.
    'library-service.test.js', 'library-study-service.test.js', 'lab-library-page.test.js'],
};
export const DEFAULT_FILE_TIMEOUT_MS = 2_700_000;
export const SHARD_WARN_MINUTES = 35;
export const SHARD_NAMES = [...Object.keys(NAMED), 'rest'];

export function spreadShard(name) {
  const total = Object.values(SPREAD).reduce((sum, weight) => sum + weight, 0);
  // uint32 * total stays below 2 ** 53 and the divisor is a power of two, so the slot is exact.
  let slot = Math.floor(crypto.createHash('sha256').update(name).digest().readUInt32BE(0) * total / 2 ** 32);
  for (const [shard, weight] of Object.entries(SPREAD)) {
    if (slot < weight) return shard;
    slot -= weight;
  }
  throw new Error('unreachable spread slot');
}

export function unnamedFiles(files) {
  const excluded = new Set([...PRE_RUN, ...Object.values(NAMED).flat()]);
  return files.filter((name) => name.endsWith('.test.js') && !excluded.has(name)).sort();
}

export function repoRootFrom(moduleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..');
}

export function partition(files) {
  const parts = Object.fromEntries(SHARD_NAMES.map((key) => [key, [...(NAMED[key] ?? [])]]));
  for (const name of unnamedFiles(files)) parts[spreadShard(name)].push(name);
  return parts;
}

export function shardFiles(name, testDir) {
  if (!SHARD_NAMES.includes(name)) {
    const error = new Error(`unknown shard: ${name}`);
    error.exitCode = 2;
    throw error;
  }
  const files = fs.readdirSync(testDir).filter((file) => file.endsWith('.test.js')).sort();
  return partition(files)[name].map((file) => path.join(testDir, file));
}

export function runArgv(name, {
  timeoutMs = DEFAULT_FILE_TIMEOUT_MS,
  execPath = process.execPath,
  testDir,
} = {}) {
  const files = shardFiles(name, testDir);
  return [execPath, '--test', '--test-concurrency=1', `--test-timeout=${timeoutMs}`, ...files];
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

export async function main(argv = process.argv.slice(2), {
  cwd = process.cwd(),
  root = repoRootFrom(),
  spawnFn = spawn,
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  now = Date.now,
} = {}) {
  if (path.resolve(cwd) !== path.resolve(root)) fail(`must run from repo root (${root})`);
  const [command, name, ...rest] = argv;
  const timeoutFlag = rest.find((arg) => arg.startsWith('--test-timeout='));
  const timeoutMs = timeoutFlag ? Number(timeoutFlag.slice('--test-timeout='.length)) : DEFAULT_FILE_TIMEOUT_MS;
  if ((timeoutFlag && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))) fail('invalid --test-timeout');
  if (command === 'list') {
    if (!SHARD_NAMES.includes(name) || rest.length) fail('usage: ci-shards.mjs list <shard>');
    const files = shardFiles(name, path.join(root, 'test'));
    stdout.write(files.map((file) => path.basename(file)).join('\n') + (files.length ? '\n' : ''));
    return 0;
  }
  if (command === 'run') {
    if (!SHARD_NAMES.includes(name)) fail(`unknown shard: ${name}`);
    const extra = rest.filter((arg) => !arg.startsWith('--test-timeout='));
    if (extra.length) fail('usage: ci-shards.mjs run <shard> [--test-timeout=<ms>]');
    const argvRun = runArgv(name, { timeoutMs, testDir: path.join(root, 'test') });
    const started = now();
    const child = spawnFn(argvRun[0], argvRun.slice(1), { stdio: 'inherit', cwd: root });
    return await new Promise((resolve) => {
      // Only the first of error and exit decides the outcome; a late one is ignored.
      let settled = false;
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        stderr.write(`${error.message}\n`);
        resolve(1);
      });
      child.on('exit', (code, signal) => {
        if (settled) return;
        settled = true;
        const minutes = (now() - started) / 60_000;
        // Test-process time only; setup and the rest pre-steps took up to about 3.6 more minutes (#317).
        if (env.GITHUB_ACTIONS === 'true' && minutes > SHARD_WARN_MINUTES) {
          stdout.write(`::warning title=Windows shard test time::${name} ran its tests for ${minutes.toFixed(1)} min (over ${SHARD_WARN_MINUTES}); re-measure and rebalance as the .github/workflows/test.yml header describes\n`);
        }
        resolve(signal ? 1 : code ?? 1);
      });
    });
  }
  fail('usage: ci-shards.mjs list|run <shard> [--test-timeout=<ms>]');
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct && !process.env.NODE_TEST_CONTEXT) process.exit(await main());
