import fs from "node:fs";
import path from "node:path";

export interface LockHandle {
  release: () => void;
}

/**
 * Lightweight cross-process atomic file lock using O_CREAT | O_EXCL ("wx").
 * Automatically reclaims stale locks older than `staleMs`.
 */
export function tryAcquireFileLock(
  lockPath: string,
  staleMs = 60_000
): LockHandle | null {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {
    return null;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Ignore cleanup failure
          }
        }
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        return null;
      }
      // Check whether the existing lock is stale
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return null;
    }
  }
  return null;
}
