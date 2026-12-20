// The thread of the solver child (tools/lab-solver-child.js) that ends it when its parent is gone. The parent holds the
// other end of a pipe and writes nothing: however the parent goes, the system closes that end and the read below
// returns. The thread does nothing else, so a main thread or a solver thread that is busy holds up nothing here.
//
// It ends its own process and no other: no process is looked up and no pid but its own is used. SIGKILL, because an
// orderly exit would wait for this very thread. An end of file that comes before the read is waiting for it stays.
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

if (typeof workerData?.parentPipe === 'number') {
  const byte = Buffer.alloc(1);
  parentPort.postMessage('armed');
  let open = true;
  while (open) { try { open = fs.readSync(workerData.parentPipe, byte, 0, 1, null) > 0; } catch { open = false; } }
  process.kill(process.pid, 'SIGKILL');
}
