import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fstatExact, lstatExact } from "../shared/exact-stat.js";
export function writePrivateJson(file, value) {
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomUUID()}.tmp`,
  );
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
}

// #486: another process replaces these files whole (engine/state.js writeJsonAtomic renames a new file over the name),
// so the file opened here can lose its name before the checks. Only that shape is read again, from a new open and
// through every check: a regular file with at most its one link, and at its name another regular file with one link.
// Anything else is refused where it is first seen, and so is a name that never holds still.
const READ_ATTEMPTS = 5;
// `attempts` 1 is for a caller that does as well without the file: it is looked at once and never waited for.
export function readPrivateJson(file, maxBytes = 2 * 1024 * 1024, attempts = READ_ATTEMPTS) {
  for (let attempt = 1; ; attempt += 1) {
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      // Exact identities (#308): a Number-valued ino past 2^53 (Windows) can match a replacement.
      const stat = fstatExact(fd),
        current = lstatExact(file);
      const safe =
        stat.isFile() &&
        stat.nlink <= 1 &&
        stat.size <= maxBytes &&
        current.isFile() && // lstat: a symbolic link is not one
        current.nlink <= 1 &&
        current.size <= maxBytes;
      const same = current.dev === stat.dev && current.ino === stat.ino;
      // Mid-rename the name can still give the opened file with its link gone: it is that file all the same.
      if (safe && same && stat.nlink === 1)
        return JSON.parse(fs.readFileSync(fd, "utf8"));
      if (!safe || current.nlink !== 1 || attempt >= attempts)
        throw Object.assign(new Error("Unsafe JSON file"), {
          code: "APP_FILE_INVALID",
        });
    } finally {
      fs.closeSync(fd);
    }
  }
}
