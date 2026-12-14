// A Windows program that locks a file's bytes (#393 (7)): PowerShell opens the file sharing read and write — so another
// process's open succeeds — and locks its whole length (FileStream.Lock), so another process's read of those bytes fails
// (ERROR_LOCK_VIOLATION, EBUSY in Node). It says `held` once the lock is in place (if it cannot open or lock the file it
// exits 2 without saying so). Once `go()` has been called it keeps the lock `holdMs` more, then unlocks, closes the file,
// says `closed` and exits 0. Past `gateMs` without `go()` it lets go and exits 3 — a bound on the holder, not a timing
// a test asserts. `goFile` must be outside the directory under test.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { registerOwnedProcess } from './owned-fixtures.mjs';
import { within } from './sharing-holder.mjs';

export function holdRange(file, { goFile, holdMs = 200, gateMs = 60_000 }) {
  if (process.platform !== 'win32') throw new Error('holdRange needs Windows');
  if (!goFile) throw new TypeError('goFile is required');
  const quoted = (name) => name.replace(/'/g, "''");
  const script = `try { $f = [System.IO.File]::Open('${quoted(file)}', 'Open', 'Read', 'ReadWrite'); $n = $f.Length; $f.Lock(0, $n) } `
    + `catch { [Console]::Error.WriteLine($_.Exception.Message); exit 2 }; `
    + `$gate = [System.Diagnostics.Stopwatch]::StartNew(); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); `
    + `while (-not (Test-Path -LiteralPath '${quoted(goFile)}')) { if ($gate.ElapsedMilliseconds -ge ${gateMs}) { $f.Unlock(0, $n); $f.Close(); exit 3 }; Start-Sleep -Milliseconds 20 }; `
    + `Start-Sleep -Milliseconds ${holdMs}; $f.Unlock(0, $n); $f.Close(); [Console]::Out.WriteLine('closed')`;
  const holder = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '', launchError = null;
  const closed = new Promise((resolve) => { holder.on('close', (code) => resolve(code)); });
  const held = new Promise((resolve, reject) => {
    holder.on('error', (error) => { launchError = error; reject(error); });
    holder.stdout?.on('data', (chunk) => { out += chunk; if (out.includes('held')) resolve(); });
    holder.stderr?.on('data', (chunk) => { err += chunk; });
    closed.then((code) => reject(launchError ?? new Error(`the holder ended (${code}) before it locked the file: ${out.trim()} ${err}`)));
  });
  held.catch(() => {}); // the caller awaits it
  if (holder.pid) registerOwnedProcess(holder, 'byte-range lock holder');
  let gone = false;
  return {
    held: within(held, 30_000, 'the holder to lock the file'),
    closed,
    output: () => `${out.trim()} ${err.trim()}`.trim(),
    // The countdown starts now (once).
    go() { if (!gone) { gone = true; fs.closeSync(fs.openSync(goFile, 'w')); } },
    async stop() {
      if (holder.pid && holder.exitCode === null && holder.signalCode === null) holder.kill();
      await within(closed, 10_000, 'the holder to exit').catch(() => {});
    },
  };
}
