import { setTimeout as delay } from 'node:timers/promises';
import { descendants } from './process-table.js';

const POLL_MS = 100;
const IDENTITY_TOLERANCE_MS = 2000;

export const sameProcess = (entry, startedAt) => Boolean(entry) && !entry.zombie && Number.isFinite(startedAt) && Math.abs(entry.startedAt - startedAt) <= IDENTITY_TOLERANCE_MS;

export class ProcessControl {
  #platform;

  constructor({ platform }) {
    this.#platform = platform;
  }

  async identity(pid) {
    const entry = (await this.#platform.processes()).get(pid);
    return entry && !entry.zombie ? { pid, ppid: entry.ppid, startedAt: entry.startedAt, command: entry.command } : null;
  }

  async stopTree(rootPid, { grace = 10_000, force = true, known = [], immediately = false, startedAt = null } = {}) {
    const tracked = new Map();
    let unverified = false;
    const collect = async () => {
      const table = await this.#platform.processes();
      const root = table.get(rootPid);
      const reused = startedAt !== null && root && !root.zombie && !sameProcess(root, startedAt);
      unverified = Boolean(reused);
      if (!reused) for (const entry of descendants(table, rootPid, { groups: this.#platform.detached })) tracked.set(entry.pid, entry);
      for (const entry of known) {
        if (sameProcess(table.get(entry.pid), entry.startedAt)) {
          for (const child of descendants(table, entry.pid, { groups: false })) tracked.set(child.pid, child);
        }
      }
      return [...tracked.values()].filter((entry) => sameProcess(table.get(entry.pid), entry.startedAt));
    };
    let alive = await collect();
    if (unverified) return { stopped: false, unverified: true, forced: false, remaining: [] };
    if (!alive.length) return { stopped: true, forced: false, remaining: [] };
    if (!immediately) {
      this.#platform.signal(alive, { rootPid, force: false });
      alive = await this.#waitGone(collect, tracked, grace);
      if (!alive.length) return { stopped: true, forced: false, remaining: [] };
      if (!force) return { stopped: false, forced: false, remaining: alive };
    }
    this.#platform.signal(alive, { rootPid, force: true });
    alive = await this.#waitGone(collect, tracked, 5000);
    if (alive.length) {
      this.#platform.signal(alive, { rootPid, force: true });
      alive = await this.#waitGone(collect, tracked, 2000);
    }
    return { stopped: alive.length === 0, forced: true, remaining: alive };
  }

  async #waitGone(collect, tracked, timeout) {
    const deadline = Date.now() + timeout;
    let nextCheck = 0;
    for (;;) {
      const quick = [...tracked.keys()].some((pid) => this.#platform.alive(pid));
      if (!quick || Date.now() >= nextCheck) {
        const alive = await collect();
        if (!alive.length) return alive;
        if (Date.now() >= deadline) return alive;
        nextCheck = Date.now() + 500;
      }
      await delay(POLL_MS);
    }
  }
}
