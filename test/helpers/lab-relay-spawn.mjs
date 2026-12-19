// What the relay of the lab's solver child (tools/lab-solver-relay.js) starts, in tests: its `spawnChild`, loaded in the
// relay's thread. The test reaches it over a BroadcastChannel named in this module's URL (`?channel=`), which `mode`
// and `refuse` also choose from:
//   mode=real        a real child (the default); told `destroy-pipe` or `disconnect`, it does that to the child's handle
//   mode=unkillable  a real child whose handle neither signals nor closes its pipe for the relay (told `destroy-pipe`, the
//                    test still closes it); each signal asked of it is said on the channel, and each message the relay
//                    writes to it, as it is handed over ({ writing: its keys, whole: whether it was written at once }),
//                    and the relay's closing of its channel ({ disconnected })
//   mode=answering   no process: a ChildProcess that answers a start and ends when told `exit`; what it is sent and every
//                    signal asked of it are said on the channel
//   mode=thread-ends a real child, whose pid is said on the channel; then the relay's thread ends, before spawn returns
//   mode=never-made  no process could be made: a ChildProcess without a pid that says so ('error', then 'close')
//   mode=throws      spawn throws
//   mode=held        a real child; the first message it says holds the relay's thread (`hold` ms, its own loop not
//                    turning: nothing is read), and the wall-clock times the hold began and ended are said ({ held })
//   mode=held-exit   a real child; its end holds the relay's thread `hold` ms right after the relay heard it (and said so
//                    on its port), before it reads what is left in the channel or tells the death ({ heldAtExit }). The
//                    channel's end, which a killed child's often gives first, is told after the exit, as it is when the
//                    channel still has something to read
//   mode=held-reply  a real child; its first answer to a request of `type` holds the relay's thread `hold` ms once the
//                    relay has read it, before it passes it on ({ heldReply }): main's worker held right before it posts
//                    that answer is the same
// In every mode with a real child, the moment the relay hears the child's end is said first ({ exitAt }, the epoch in ms).
// Told `throw` or `reject` (mode=real), something goes wrong in the relay's thread: an error nobody catches, a promise
// nobody handles. Told `kill`, the child's handle signals it (SIGKILL), which the relay did not ask for: a death.
//   refuse=<type>    a write of a message of that type is refused, as an allocation refused before a byte left
//   stderr=1         a real child's standard error is a pipe, and its last 4,096 characters are said on the channel
//                    ({ stderr, bytes, complete }: at most every 100 ms, at its exit, and when the pipe is read to its end)
// Whatever the relay asks of spawn is said on the channel first ({ spawned }).
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

const options = new URL(import.meta.url).searchParams;
const channel = new BroadcastChannel(options.get('channel'));
channel.unref();
const say = (message) => { channel.postMessage(message); };
const mode = options.get('mode') ?? 'real';
const refuse = options.get('refuse');
const stderr = options.get('stderr') === '1';

function answering() {
  const child = new EventEmitter();
  const pipe = Object.assign(new EventEmitter(), { destroy: () => pipe });
  Object.assign(child, { pid: 4242, connected: true, exitCode: null, signalCode: null, stdio: [null, null, null, pipe, null] });
  child.kill = (signal) => { say({ kill: signal }); return true; };
  child.disconnect = () => { child.connected = false; process.nextTick(() => child.emit('disconnect')); };
  child.send = (message, done) => {
    say({ sent: message?.type ?? null });
    setImmediate(() => done?.(null));
    if (message?.type === 'start') setImmediate(() => child.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } }));
    return true;
  };
  channel.onmessage = ({ data }) => { if (data?.do === 'exit') { child.emit('exit', null, 'SIGKILL'); child.emit('close', null, 'SIGKILL'); } };
  return child;
}

export function spawnChild(program, args, spawnOptions) {
  const { cwd, env, detached, windowsHide, serialization, stdio } = spawnOptions;
  say({ spawned: { program, args, options: { cwd, env, detached, windowsHide, serialization, stdio } } });
  if (mode === 'answering') return answering();
  if (mode === 'throws') throw Object.assign(new Error('injected'), { code: 'EMFILE' });
  if (mode === 'never-made') {
    const child = new EventEmitter();
    Object.assign(child, { pid: undefined, connected: false, stdio: [null, null, null, null, null], kill: () => { say({ kill: true }); return false; } });
    process.nextTick(() => { child.emit('error', Object.assign(new Error('injected'), { code: 'ENOENT' })); child.emit('close', -2, null); });
    return child;
  }
  // (What is said as spawned above is what the relay asked for: the standard error of `stderr` is the test's.)
  const child = spawn(program, args, stderr ? { ...spawnOptions, stdio: spawnOptions.stdio.map((io, at) => (at === 2 ? 'pipe' : io)) } : spawnOptions);
  if (stderr) {
    // A bounded tail (r3, both seats): a child that writes without end neither grows this thread nor floods the channel.
    // Its bytes are counted as they come, before they are decoded (a character split across chunks is decoded whole).
    const decoder = new StringDecoder('utf8');
    let tail = '';
    let bytes = 0;
    let due = null;
    // Once read to its end it stays so, whatever is said after (r5, astra: an exit after the end said `false`).
    let complete = false;
    const tell = () => { if (due) clearTimeout(due); due = null; say({ stderr: tail, bytes, complete }); };
    child.stderr.on('data', (chunk) => {
      bytes += chunk.length;
      tail = (tail + decoder.write(chunk)).slice(-4096);
      if (!due) { due = setTimeout(tell, 100); due.unref(); }
    });
    child.stderr.on('end', () => { tail = (tail + decoder.end()).slice(-4096); complete = true; tell(); });
    // Said at its exit as well (r4, astra): a relay that quits on the exit may not stay for the pipe's end.
    child.prependOnceListener('exit', tell);
  }
  if (mode === 'thread-ends') { say({ pid: child.pid }); process.exit(1); }
  child.prependOnceListener('exit', () => { say({ exitAt: performance.timeOrigin + performance.now() }); });
  if (mode === 'held') {
    const ms = Number(options.get('hold'));
    child.prependOnceListener('message', () => { const start = Date.now(); while (Date.now() - start < ms); say({ held: [start, Date.now()] }); });
  }
  if (mode === 'held-reply') {
    const ms = Number(options.get('hold'));
    const type = options.get('type');
    const ids = new Set();
    let held = false;
    const send = child.send.bind(child);
    child.send = (message, ...rest) => { if (message?.type === type) ids.add(message.id); return send(message, ...rest); };
    child.prependListener('message', (message) => {
      if (held || !ids.has(message?.id)) return;
      held = true;
      const start = Date.now();
      while (Date.now() - start < ms);
      say({ heldReply: [start, Date.now()] });
    });
  }
  if (mode === 'held-exit') {
    const ms = Number(options.get('hold'));
    const emit = child.emit.bind(child);
    let exited = false;
    let parked = null;
    child.emit = (event, ...args) => {
      if (event === 'disconnect' && !exited) { parked = args; return true; }
      if (event !== 'exit') return emit(event, ...args);
      exited = true;
      const heard = emit(event, ...args);
      const start = Date.now();
      while (Date.now() - start < ms);
      say({ heldAtExit: [start, Date.now()] });
      if (parked) emit('disconnect', ...parked);
      return heard;
    };
  }
  const pipe = child.stdio[3];
  const destroyPipe = pipe.destroy.bind(pipe);
  if (mode === 'unkillable') {
    child.kill = (signal) => { say({ kill: signal }); return false; };
    child.stdio[3].destroy = () => child.stdio[3];
    const send = child.send.bind(child);
    child.send = (message, done) => { const whole = send(message, done); say({ writing: Object.keys(message ?? {}), whole }); return whole; };
    child.once('disconnect', () => { say({ disconnected: true }); });
  }
  if (refuse) {
    const send = child.send.bind(child);
    child.send = (message, done) => {
      if (message?.type !== refuse) return send(message, done);
      setImmediate(() => done(Object.assign(new Error('injected'), { code: 'ENOMEM' })));
      return true;
    };
  }
  channel.onmessage = ({ data }) => {
    if (data?.do === 'destroy-pipe') destroyPipe();
    if (data?.do === 'disconnect') child.disconnect();
    if (data?.do === 'kill') child.kill('SIGKILL');
    if (data?.do === 'throw') setImmediate(() => { throw new Error('injected'); });
    if (data?.do === 'reject') void Promise.reject(new Error('injected'));
  };
  return child;
}
