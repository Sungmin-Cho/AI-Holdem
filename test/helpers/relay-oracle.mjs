// #397: the relay's outputs, recorded from the real relay instead of built by hand.
//
// A relay output is a function of the state-changing inputs the relay received, in order: the loop's
// publications, the actions that reached it, the loop's waits (each with the time the loop gives it), the
// gate and the control file, what the engine saves beside a publication, a restart on the same store. So the unit of recording is a node of a trie of those input histories (`op`s). Each
// node records what its op produced (the op's HTTP answer, and the records the relay wrote meanwhile to a
// host stream attached from the start) and the answers of reads made there (a snapshot, an action-status
// read, a stream attached with a given cursor, a heartbeat), which change nothing. A node's outputs are
// recorded the first time a case asks for them and kept for the rest of the process: the same history
// asked again is answered from that record, and an op replayed to reach a branch (on a fresh store, from
// the root) must give the same output again, byte for byte, or the oracle notes a violation.
//
// Recording runs in a worker thread (relay-oracle-worker.mjs) that holds the one real relay (server/
// server.js startServer, on a loopback port) and the store under this file's owned temp root; this
// thread waits for each answer synchronously. So a case's own ordering of the table's microtasks is
// untouched by the relay's I/O: every relay output a case asks for is there, recorded, when it asks.
// The store is the solo lobby game's as the relay sees it: the given session token, control protocol 1,
// hints off (no hint configuration), no players file, no engine state, no study link. (#397 b6: a history whose
// ops save them, 'save', has a roster and an engine state: a game with a participant.)
// The clock of this thread's own waits: a case may hold a page open, which stands its clock in for the global one.
import { performance } from 'node:perf_hooks';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { createOwnedTempDir, registerOwnedServer } from './owned-fixtures.mjs';

const CALL_TIMEOUT_MS = 120000;

const keyOf = (value) => JSON.stringify(value);

// `fault`: what the recording's own tests make go wrong, once: `{ stall: 'start' }`, the worker never says it
// is ready; `{ stall: 'call', after: n }`, it answers the first n calls (none by default), however long they
// take, and none after; `{ loseFrame: n }`, the recording's stream loses the frame of revision n after the
// relay committed it, and the wait for it runs out then; `{ failGate: ['write', 'rename'] }`, the loop's next writes
// of the control file fail in the product's writer, one for each step named, and the op's error carries what the
// store held after it.
export function createRelayOracle({ token, label = 'relay-oracle', callTimeoutMs = CALL_TIMEOUT_MS, startTimeoutMs = CALL_TIMEOUT_MS,
  fault = null }) {
  const root = createOwnedTempDir('relay-oracle');
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./relay-oracle-worker.mjs', import.meta.url), {
    workerData: { relayOracle: true, port: port2, flag, root, token, fault },
    transferList: [port2],
  });
  worker.unref();
  let workerError = null;
  worker.on('error', (error) => { workerError = error; });
  // The worker's thread is closed with the file's other owned servers, before its temp root is removed.
  const handle = {
    listening: true,
    close(done) {
      // RELAY_ORACLE_STATS, and in CI: what the recording cost, for the file's timing (its calls, the replays
      // from a fresh store, the ops and reads recorded, the answers given from the record, and the worker's
      // time by kind).
      if (process.env.RELAY_ORACLE_STATS || process.env.CI) {
        try { console.log(`RELAY_ORACLE_STATS ${label} ${JSON.stringify(stats)} ${JSON.stringify(call({ ops: [], read: { type: 'timing' } }).answer)}`); } catch { /* the worker is gone */ }
      }
      worker.terminate().then(() => { handle.listening = false; done(); }, (error) => done(error));
    },
  };
  registerOwnedServer(handle, label);
  // A call the worker did not answer in time (or answered with nothing) leaves its request outstanding: a
  // late answer would wake the next call and be taken for its own. So the first such failure ends the
  // oracle: the worker is stopped and every later call fails at once. So does a worker that does not start:
  // the file's cases share one oracle, and each must fail at once, not wait for a worker of its own.
  let broken = null;
  const end = (message) => { broken = message; void worker.terminate().catch(() => {}); };
  const fail = (message) => { end(message); throw new Error(message); };
  // Until the worker sets the flag (2 once it is ready, 1 with each answer), or `ms` has passed. It is the
  // flag's value that tells, not the wake: the worker sets the flag and then wakes this thread, so a wake can
  // come late, into the next wait.
  const flagged = (ms) => {
    const deadline = performance.now() + ms;
    for (let left = ms; Atomics.load(flag, 0) === 0; left = deadline - performance.now()) {
      if (left <= 0) return false;
      Atomics.wait(flag, 0, 0, left);
    }
    return true;
  };
  if (!flagged(startTimeoutMs)) end(`the recording worker did not start in ${startTimeoutMs} ms`);
  // An ended oracle answers nothing more, what it has recorded included.
  const alive = () => {
    // The worker's own error arrives once this thread is back in its event loop: a later call names it.
    if (broken) throw new Error(`${label}: the recording oracle is broken: ${broken}${workerError ? ` (${workerError.message})` : ''}`);
    if (workerError) throw new Error(`${label}: the recording worker failed: ${workerError.message}`);
  };
  const call = (message) => {
    alive();
    Atomics.store(flag, 0, 0);
    port1.postMessage(message);
    if (!flagged(stats.calls <= (fault?.after ?? 0) ? CALL_TIMEOUT_MS : callTimeoutMs)) fail(`${label}: a recording took over ${callTimeoutMs} ms`);
    const received = receiveMessageOnPort(port1);
    if (!received) fail(`${label}: the recording worker answered nothing`);
    if (receiveMessageOnPort(port1)) fail(`${label}: the recording worker answered one call twice`);
    if (received.message.error) throw new Error(`${label}: ${received.message.error}`);
    return received.message.result;
  };

  const stats = { calls: 0, replays: 0, ops: 0, reads: 0, memoHits: 0 };
  const violations = [];
  const top = { key: '', parent: null, op: null, depth: 0, children: new Map(), output: undefined, reads: new Map() };
  const pathOf = (node) => { const nodes = []; for (let at = node; at.parent; at = at.parent) nodes.unshift(at); return nodes; };
  const run = (node, request) => {
    const nodes = pathOf(node);
    stats.calls += 1;
    const { outputs, answer, replayed } = call({ ops: nodes.map((at) => at.op), read: request });
    if (replayed) stats.replays += 1;
    for (const { depth, output } of outputs) {
      const at = nodes[depth];
      stats.ops += 1;
      if (at.output === undefined) at.output = output;
      else if (keyOf(at.output) !== keyOf(output)) violations.push(`${label}: replaying ${at.key} gave ${keyOf(output)}, recorded ${keyOf(at.output)}`);
    }
    return answer;
  };
  return {
    root: top,
    stats, violations,
    // The node reached from `node` by `op`: the same op from the same node is the same node.
    child(node, op) {
      const key = keyOf(op);
      let next = node.children.get(key);
      if (!next) {
        next = { key: `${node.key}/${key}`, parent: node, op, depth: node.depth + 1, children: new Map(), output: undefined, reads: new Map() };
        node.children.set(key, next);
      }
      return next;
    },
    // What the op of `node` produced.
    output(node) {
      alive();
      if (node.output !== undefined) { stats.memoHits += 1; return node.output; }
      run(node, null);
      return node.output;
    },
    // The relay's answer to a read at `node`.
    read(node, request) {
      alive();
      const key = keyOf(request);
      if (node.reads.has(key)) { stats.memoHits += 1; return node.reads.get(key); }
      stats.reads += 1;
      const answer = run(node, request);
      node.reads.set(key, answer);
      return answer;
    },
  };
}
