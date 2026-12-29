// A Windows program that holds a file open without sharing anything, as a scanner or a backup tool might (#368, #384):
// while it does, Node's own open of the file fails EBUSY. PowerShell opens the file with FileShare.None and says `held`
// (if it cannot open it, it exits 2 without saying so). Once `go()` has been called it holds the file `holdMs` more,
// then lets go and exits 0 on its own. Its own stopwatch, started before `held`, bounds its life should `go()` never
// come: past `gateMs` it lets go and exits 3 — a bound on the holder, not something a test asserts about time.
// It also says when it saw `go` (`go <epoch ms>`) and when it let go (`closed <epoch ms>`), on the clock the test's
// `Date.now()` reads, so a test can say when the holder let go (`times()`): a test that reads the file while it is held is
// bounded, and the holder is a process of its own that a loaded machine may run late. (The stamps are the holder's own
// account; PowerShell can itself be descheduled between letting go and stamping it.)
// `lingerMs` keeps it from ending for that long after it has let go and said so, as a program that is slow to exit would.
// `goFile` must be outside the directory under test (it is how the test tells the holder to start counting).
// With `directory: true` it holds a directory instead, opened for listing without sharing anything (as a backup tool
// might): Node's listing of it then fails EBUSY, while its metadata and its ACL still read. .NET Framework has no way to
// open a directory, so the holder declares CreateFileW (FILE_LIST_DIRECTORY, no sharing, FILE_FLAG_BACKUP_SEMANTICS).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { registerOwnedProcess } from './owned-fixtures.mjs';

// A wait that ends: what the promise settles to, or an error once `ms` have passed.
export function within(promise, ms, what) {
  let timer;
  const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const DIRECTORY_OPEN = "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles; "
  + 'public static class HeldDirectory { [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] '
  + "public static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template); }'; ";

export function holdWithoutSharing(file, { goFile, holdMs = 2000, gateMs = 60_000, directory = false, lingerMs = 0 }) {
  if (process.platform !== 'win32') throw new Error('holdWithoutSharing needs Windows');
  if (!goFile) throw new TypeError('goFile is required');
  const quoted = (name) => name.replace(/'/g, "''");
  const open = directory
    ? `${DIRECTORY_OPEN}$f = [HeldDirectory]::CreateFileW('${quoted(file)}', 1, 0, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero); `
      + 'if ($f.IsInvalid) { [Console]::Error.WriteLine([Runtime.InteropServices.Marshal]::GetLastWin32Error()); exit 2 }; '
    : `try { $f = [System.IO.File]::Open('${quoted(file)}', 'Open', 'Read', 'None') } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 2 }; `;
  const script = open
    + `$gate = [System.Diagnostics.Stopwatch]::StartNew(); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); `
    + `while (-not (Test-Path -LiteralPath '${quoted(goFile)}')) { if ($gate.ElapsedMilliseconds -ge ${gateMs}) { $f.Close(); exit 3 }; Start-Sleep -Milliseconds 20 }; `
    + `[Console]::Out.WriteLine('go ' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()); [Console]::Out.Flush(); `
    + `Start-Sleep -Milliseconds ${holdMs}; $f.Close(); [Console]::Out.WriteLine('closed ' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()); [Console]::Out.Flush()`
    + (lingerMs > 0 ? `; Start-Sleep -Milliseconds ${lingerMs}` : '');
  const holder = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  // Listen before anything can fail: a launch that fails reports `error` (and no pid).
  let out = '', err = '', launchError = null;
  const closed = new Promise((resolve) => { holder.on('close', (code) => resolve(code)); });
  const held = new Promise((resolve, reject) => {
    holder.on('error', (error) => { launchError = error; reject(error); });
    // A launch that fails for want of descriptors (EMFILE) has no output streams; its `error` is what the test reports.
    holder.stdout?.on('data', (chunk) => { out += chunk; if (out.includes('held')) resolve(); });
    holder.stderr?.on('data', (chunk) => { err += chunk; });
    closed.then((code) => reject(launchError ?? new Error(`the holder ended (${code}) before it held the file: ${out.trim()} ${err}`)));
  });
  held.catch(() => {}); // the caller awaits it
  if (holder.pid) registerOwnedProcess(holder, 'file holder without sharing');
  return {
    held: within(held, 30_000, 'the holder to hold the file'),
    closed,
    output: () => `${out.trim()} ${err.trim()}`.trim(),
    // When the holder saw `go` and when it let go (epoch ms, as `Date.now()`), null for a moment not (yet) said.
    times() { return holderTimes(out); },
    // The countdown starts now.
    go() { fs.closeSync(fs.openSync(goFile, 'w')); },
    // Whatever happened, the holder does not outlive the test.
    async stop() {
      if (holder.pid && holder.exitCode === null && holder.signalCode === null) holder.kill();
      await within(closed, 10_000, 'the holder to exit').catch(() => {});
    },
  };
}

// What a holder's output says of when it saw `go` and when it let go.
export function holderTimes(output) {
  const at = (word) => { const found = new RegExp(`^${word} (\\d+)\\s*$`, 'm').exec(output); return found ? Number(found[1]) : null; };
  return { goSeenAt: at('go'), closedAt: at('closed') };
}
