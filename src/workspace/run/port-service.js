import { processError } from '../core/errors.js';

const CACHE_MS = 1000;

export class PortService {
  #platform;
  #owners = new Set();
  #cache = null;

  constructor({ platform }) {
    this.#platform = platform;
  }

  addOwnerLookup(lookup) {
    this.#owners.add(lookup);
  }

  async getActivePorts({ fresh = false } = {}) {
    if (fresh || !this.#cache || Date.now() - this.#cache.at > CACHE_MS) {
      const listeners = this.#platform.listeners();
      this.#cache = { at: Date.now(), listeners };
      listeners.catch(() => {
        this.#cache = null;
      });
    }
    const entries = await this.#cache.listeners;
    const lookups = await Promise.all([...this.#owners].map((lookup) => lookup(entries).catch(() => () => null)));
    return entries.map((entry) => Object.assign({ ...entry, executionId: null, projectId: null, configurationId: null, owner: null, container: null, managed: false }, ...lookups.map((lookup) => lookup(entry) ?? {})));
  }

  async inspectPort(port) {
    const listeners = (await this.getActivePorts({ fresh: true })).filter((entry) => entry.port === port);
    return { port, available: listeners.length === 0, listeners };
  }

  async assertAvailable(ports, component) {
    if (!ports.length) return;
    const active = await this.getActivePorts({ fresh: true });
    const conflicts = ports.map((port) => ({ port, listeners: active.filter((entry) => entry.port === port) })).filter((entry) => entry.listeners.length);
    if (!conflicts.length) return;
    const [first] = conflicts;
    const [owner] = first.listeners;
    const who = owner.container ? `the container ${owner.container}` : owner.owner ? `“${owner.owner}”, started by Prism` : owner.pid ? `${owner.process ?? 'another program'} (PID ${owner.pid})` : 'another program';
    throw processError('port-occupied', `Port ${first.port} is already used by ${who}.`, {
      component,
      data: { conflicts },
      recovery: ['Stop the program that uses the port.', 'Change the port of one of the two programs.', 'Start anyway if this program does not need the port.'],
    });
  }
}
