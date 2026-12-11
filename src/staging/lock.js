import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { WorkflowError } from '../utils/errors.js';

/** File systems without hard links report one of these. */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/**
 * A lock file that makes two git-workflow processes never stage into or commit from the
 * same staging areas at the same time. It holds the owner's process id; a lock left behind
 * by a process that no longer exists is taken over safely.
 */
export class StagingLock {
  #file;

  /** @param {string} file */
  constructor(file) {
    this.#file = file;
  }

  /**
   * Run `fn` while holding the lock.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async hold(fn) {
    for (let attempt = 0; ; attempt += 1) {
      if (this.#create()) break;
      let owner;
      try {
        owner = this.#readOwner();
      } catch (read) {
        if (read.code === 'ENOENT' && attempt < 20) continue; // released meanwhile: retry
        throw read;
      }
      if (owner.alive || attempt > 20) {
        throw new WorkflowError(`Another git-workflow staging operation is running (process ${owner.pid || 'unknown'}).`, {
          hint: `Wait for it to finish. If no git-workflow process is running, remove ${this.#file}.`,
        });
      }
      StagingLock.removeStale(this.#file, owner.text);
    }
    try {
      return await fn();
    } finally {
      rmSync(this.#file, { force: true });
    }
  }

  /**
   * Remove a lock held by a process that no longer exists. The lock is first moved aside and
   * removed only if it still is that stale lock: when two processes take over the same stale
   * lock, the second one must not delete the lock the first one has created meanwhile.
   * @param {string} file
   * @param {string} staleText the content that was judged stale
   */
  static removeStale(file, staleText) {
    const aside = `${file}.${process.pid}.stale`;
    try {
      renameSync(file, aside);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let text = null;
    try {
      text = readFileSync(aside, 'utf8');
    } catch {
      // unreadable: treat as not ours to delete
    }
    if (text !== staleText) {
      // Another process took the lock over meanwhile: put its lock back (never over a newer one).
      try {
        linkSync(aside, file);
      } catch {
        // the lock path is taken again; that process holds the lock now
      }
    }
    rmSync(aside, { force: true });
  }

  /**
   * Create the lock with this process id already in it (written to a private file, then
   * hard-linked into place), so no other process can ever see an empty lock.
   * @returns {boolean} false when the lock exists
   */
  #create() {
    const temp = `${this.#file}.${process.pid}.new`;
    writeFileSync(temp, String(process.pid), { mode: 0o600 });
    try {
      linkSync(temp, this.#file);
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      if (!NO_HARD_LINKS.has(error.code)) throw error;
      // No hard links on this file system: create it directly. A reader that sees it before
      // the id is written treats it as held (#readOwner: a new empty lock is "alive").
      try {
        writeFileSync(this.#file, String(process.pid), { flag: 'wx', mode: 0o600 });
        return true;
      } catch (direct) {
        if (direct.code === 'EEXIST') return false;
        throw direct;
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  /** Who holds the lock: { pid, text, alive }. Throws ENOENT when it was released. */
  #readOwner() {
    const text = readFileSync(this.#file, 'utf8');
    const pid = /^\d+$/.test(text.trim()) ? Number(text.trim()) : 0;
    if (pid <= 0) {
      // Not written by this version (an empty or garbled file): stale once it is old.
      return { pid, text, alive: Date.now() - statSync(this.#file).mtimeMs < 10_000 };
    }
    try {
      process.kill(pid, 0);
      return { pid, text, alive: true };
    } catch (probe) {
      return { pid, text, alive: probe.code === 'EPERM' };
    }
  }
}
