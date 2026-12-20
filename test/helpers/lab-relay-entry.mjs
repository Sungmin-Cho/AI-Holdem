// The relay of the lab's solver child (tools/lab-solver-relay.js) as tests start it: the same relay, in a thread of its
// own, whose spawn is the `spawnChild` of the module the test named (`spawnModule`, test/helpers/lab-relay-spawn.mjs).
// The product's relay loads nothing it is not written to load (test/boundaries.test.js): the test's module is loaded
// here. One that cannot be read ends this thread before it asks for a child, as the relay does when something goes wrong
// that early. Run any other way (a test runner takes every module under test/ for a test file), it does nothing.
import { isMainThread, workerData } from 'node:worker_threads';
import { relayThread } from '../../tools/lab-solver-relay.js';

if (!isMainThread) {
  let spawnChild;
  try { ({ spawnChild } = await import(workerData.spawnModule)); } catch { process.exit(1); }
  await relayThread({ ...workerData, spawnChild });
}
