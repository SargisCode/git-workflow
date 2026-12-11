import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { WorkflowError } from '../utils/errors.js';

const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

export class StagingLock {
  #file;

  constructor(file) {
    this.#file = file;
  }

  async hold(fn) {
    for (let attempt = 0; ; attempt += 1) {
      if (this.#create()) break;
      let owner;
      try {
        owner = this.#readOwner();
      } catch (read) {
        if (read.code === 'ENOENT' && attempt < 20) continue;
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
    } catch {}
    if (text !== staleText) {
      try {
        linkSync(aside, file);
      } catch {}
    }
    rmSync(aside, { force: true });
  }

  #create() {
    const temp = `${this.#file}.${process.pid}.new`;
    writeFileSync(temp, String(process.pid), { mode: 0o600 });
    try {
      linkSync(temp, this.#file);
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      if (!NO_HARD_LINKS.has(error.code)) throw error;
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

  #readOwner() {
    const text = readFileSync(this.#file, 'utf8');
    const pid = /^\d+$/.test(text.trim()) ? Number(text.trim()) : 0;
    if (pid <= 0) {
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
