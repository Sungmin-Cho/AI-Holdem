// #384: what this process's study client does with a parent's loop lock record around a parent attach.
//
// It wraps the shared `fs` and the global `fetch` the client uses (tools/study-service.js opens through `fs` and
// sends through `fetch`), so it sees only this process's own opens and requests — never a study child's.
// - `opens`: the opens of the record; `atPost`: how many came before the first attach request; `posts`: attach
//   requests sent; `afterPost()`: opens after the first attach request; `events`: in order, 'open' for an open of the
//   record, 'fail' for the injected failure, 'post' for an attach request; `betweenPosts()`: the events between the
//   first two requests, repeats collapsed ('open', 'fail,open', ...), or null with fewer than two.
// - `answer(n)`: for the n-th attach request, a function that answers it in place of the service, or null to send it.
// - `failAfterPost`: a function returning the error the first open of the record after the first attach request
//   throws (once).
// Call `restore()` when done.
import fs from 'node:fs';
import path from 'node:path';

// A path by its folder's real name (Windows can spell a temporary folder short, 8.3, or long; macOS keeps one behind
// a symbolic link). The file itself is not touched. A folder that is gone (#393 (5): the lock directory moved away
// while a reader still opens the record by its old path) is named through its nearest existing ancestor, so that open
// is still counted.
function canonical(file) {
  const resolved = path.resolve(String(file));
  const rest = [path.basename(resolved)];
  let dir = path.dirname(resolved);
  for (;;) {
    try { return path.join(fs.realpathSync.native(dir), ...rest); } catch { /* gone: try its parent */ }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    rest.unshift(path.basename(dir));
    dir = parent;
  }
}

export function watchParentRecord(store, { answer = null, failAfterPost = null } = {}) {
  const record = canonical(path.join(store, 'loop.lock.d', 'pid'));
  const realOpen = fs.openSync, realFetch = globalThis.fetch;
  const seen = { opens: 0, atPost: null, posts: 0, events: [] };
  let failed = false;
  fs.openSync = function openWatched(file, ...rest) {
    if (canonical(file) === record) {
      if (failAfterPost && !failed && seen.atPost !== null) { failed = true; seen.events.push('fail'); throw failAfterPost(); }
      seen.opens += 1;
      seen.events.push('open');
    }
    return realOpen.call(this, file, ...rest);
  };
  globalThis.fetch = function fetchWatched(url, init) {
    if (String(url).endsWith('/internal/parent-attach')) {
      seen.posts += 1;
      seen.events.push('post');
      if (seen.atPost === null) seen.atPost = seen.opens;
      const scripted = answer?.(seen.posts);
      if (scripted) return scripted();
    }
    return realFetch.call(this, url, init);
  };
  seen.afterPost = () => (seen.atPost === null ? 0 : seen.opens - seen.atPost);
  seen.betweenPosts = () => {
    const first = seen.events.indexOf('post');
    const second = first < 0 ? -1 : seen.events.indexOf('post', first + 1);
    if (second < 0) return null;
    return seen.events.slice(first + 1, second).filter((event, i, all) => i === 0 || event !== all[i - 1]).join(',');
  };
  seen.restore = () => { fs.openSync = realOpen; globalThis.fetch = realFetch; };
  return seen;
}
