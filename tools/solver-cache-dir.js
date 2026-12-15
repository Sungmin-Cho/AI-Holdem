// Where the solver keeps what it can rebuild (epic 404 D4): a folder of the
// user's cache, outside any game store. Anything in it may be deleted.
import os from 'node:os';
import path from 'node:path';

export function solverCacheDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const set = (value) => (value && path.isAbsolute(value) ? value : null);
  const base = platform === 'darwin' ? path.join(home, 'Library', 'Caches')
    : platform === 'win32' ? set(env.LOCALAPPDATA) ?? path.join(home, 'AppData', 'Local')
      : set(env.XDG_CACHE_HOME) ?? path.join(home, '.cache');
  return path.join(base, 'ai-holdem', 'solver');
}
