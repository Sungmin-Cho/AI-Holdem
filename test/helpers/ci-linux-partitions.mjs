import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PRE_RUN, NAMED, SHARD_WARN_MINUTES, repoRootFrom } from './ci-shards.mjs';

// CI-only Linux split. Each Linux Node job runs one of five complete partitions
// (services, loops, mixed, mixed-b, rest) so that none comes near the 40-minute job cap. The inventory is what plain
// `node --test` auto-discovery executed under test/: every .js/.mjs/.cjs module,
// recursively, not only top-level *.test.js. That keeps helper, browser and
// fixture module executions that the old `npm run test:ci` performed (the real
// browser journeys still run in their own job). PRE_RUN is excluded from every
// partition because the workflow runs those tests before each partition.
// A file pinned in a NAMED Windows shard runs in the Linux partition that
// LINUX_NAMED_PARTITION gives that shard. A top-level *.test.js no NAMED list claims
// goes to a partition by the SHA-256 of its basename, weighted by LINUX_SPREAD (#550):
// while all of them ran in rest, every new file grew that one partition, which reached
// 37.2 min and was then cancelled at the cap. The other modules (helpers, browser,
// fixtures, nested files; seconds in all) stay in rest.
// With one partition for all of NAMED, each Windows pin grew it toward the cap
// (#394: Node 20 at 30.1 min median, 35.7 max over 11 runs).
// `loop` moved from loops to services (#397): with lobby-engine-fault in it (7.0 / 8.2 min) and the solver
// kernel (#412) in recovery (4.5 / 5.1), loops took 30.7 / 34.7 min on Node 20 / 22 and services 13.2 / 12.2.
// #470: the fourth partition, mixed, takes four Windows shards (study-b, learning-a, loop-b, recovery) and loops took loop and the ninth
// shard study-c; Linux rest had reached 28.5 / 36.5 min and services 27.3 / 31.6 (median / max over eight samples).
// #514: the tenth Windows shard, loop-c, is in services, the lightest partition once table-display-contract left study-a.
// #550: the fifth partition, mixed-b. The whole Linux suite had grown to a median of 107.4 minutes on Node 20, so even an equal split
// over four was 26.9; mixed-b took loop, study-a went to rest (no longer the home of every unnamed file) and recovery to services.
// The test.yml header has the layout's before and after minutes.
export const LINUX_PARTITION_NAMES = ['services', 'loops', 'mixed', 'mixed-b', 'rest'];
export const LINUX_NAMED_PARTITION = {
  'study-a': 'rest',
  'study-b': 'mixed',
  'learning-a': 'mixed',
  'learning-b': 'services',
  loop: 'mixed-b',
  'loop-b': 'mixed',
  'loop-c': 'services',
  recovery: 'services',
  'study-c': 'loops',
};
// The share of the hash range each partition takes, in key order. A file's partition depends only on its name, so a new
// file never moves another. Change the weights only with a new table in the test.yml header.
export const LINUX_SPREAD = { services: 2, loops: 5, mixed: 4, 'mixed-b': 6, rest: 5 };
export const LINUX_FILE_TIMEOUT_MS = 900_000;
const MODULE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

// Relative POSIX paths of every module node --test would auto-discover under
// testDir. Symlinks are never followed and node_modules is skipped.
export function testInventory(testDir) {
  const found = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else if (entry.isFile() && MODULE_EXTENSIONS.has(path.extname(entry.name))) found.push(relative);
    }
  };
  walk(testDir, '');
  return found.sort();
}

export function spreadPartition(name) {
  const total = Object.values(LINUX_SPREAD).reduce((sum, weight) => sum + weight, 0);
  // As spreadShard in ci-shards.mjs: uint32 * total stays below 2 ** 53, so the slot is exact.
  let slot = Math.floor(crypto.createHash('sha256').update(name).digest().readUInt32BE(0) * total / 2 ** 32);
  for (const [partition, weight] of Object.entries(LINUX_SPREAD)) {
    if (slot < weight) return partition;
    slot -= weight;
  }
  throw new Error('unreachable spread slot');
}

export function linuxPartition(files, name) {
  if (!LINUX_PARTITION_NAMES.includes(name)) throw new Error(`unknown linux partition: ${name}`);
  // A NAMED shard or a share of the hash range without a partition would drop its files from every partition.
  const unmapped = Object.keys(NAMED).filter((shard) => !Object.hasOwn(LINUX_NAMED_PARTITION, shard)
    || !LINUX_PARTITION_NAMES.includes(LINUX_NAMED_PARTITION[shard]));
  if (unmapped.length) throw new Error(`NAMED shard has no linux partition: ${unmapped.join(', ')}`);
  const unknown = Object.keys(LINUX_SPREAD).filter((partition) => !LINUX_PARTITION_NAMES.includes(partition));
  if (unknown.length) throw new Error(`LINUX_SPREAD names no linux partition: ${unknown.join(', ')}`);
  const list = Object.entries(NAMED)
    .filter(([shard]) => LINUX_NAMED_PARTITION[shard] === name)
    .flatMap(([, group]) => group);
  const inventory = new Set(files);
  const missing = list.filter((file) => !inventory.has(file));
  if (missing.length) throw new Error(`named test file missing: ${missing.join(', ')}`);
  const excluded = new Set([...PRE_RUN, ...Object.values(NAMED).flat()]);
  const partitionOf = (file) => (/^[^/]+\.test\.js$/.test(file) ? spreadPartition(file) : 'rest');
  return [...list, ...files.filter((file) => !excluded.has(file) && partitionOf(file) === name).sort()];
}

export function linuxFiles(testDir, name) {
  const list = linuxPartition(testInventory(testDir), name);
  // An empty file list would make node --test fall back to its default glob.
  if (!list.length) throw new Error(`linux partition is empty: ${name}`);
  return list.map((file) => path.join(testDir, ...file.split('/')));
}

export function linuxRunArgv(name, {
  testDir,
  timeoutMs = LINUX_FILE_TIMEOUT_MS,
  execPath = process.execPath,
} = {}) {
  const files = linuxFiles(testDir, name);
  return [execPath, '--test', '--test-concurrency=1', `--test-timeout=${timeoutMs}`, ...files];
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
  const fail = (message) => {
    stderr.write(`${message}\n`);
    return 2;
  };
  if (path.resolve(cwd) !== path.resolve(root)) return fail(`must run from repo root (${root})`);
  const [command, name, ...rest] = argv;
  if (command !== 'run' || !LINUX_PARTITION_NAMES.includes(name) || rest.length) {
    return fail(`usage: ci-linux-partitions.mjs run <${LINUX_PARTITION_NAMES.join('|')}>`);
  }
  let argvRun;
  try {
    argvRun = linuxRunArgv(name, { testDir: path.join(root, 'test') });
  } catch (error) {
    return fail(error.message);
  }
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
      // The Windows line (#317), five minutes under this job's 40 minute cap. It is written when the run ends, so a job cancelled
      // at the cap has none: the warning is for the runs before that one.
      if (env.GITHUB_ACTIONS === 'true' && minutes > SHARD_WARN_MINUTES) {
        stdout.write(`::warning title=Linux partition test time::${name} ran its tests for ${minutes.toFixed(1)} min (over ${SHARD_WARN_MINUTES}); re-measure and rebalance as the .github/workflows/test.yml header describes\n`);
      }
      resolve(signal ? 1 : code ?? 1);
    });
  });
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
// Not process.exit(): a pipe is asynchronous on POSIX, and an exit would drop a warning the log has not taken yet.
if (direct && !process.env.NODE_TEST_CONTEXT) process.exitCode = await main();
