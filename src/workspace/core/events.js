import { randomUUID } from 'node:crypto';

export const SEVERITIES = ['debug', 'info', 'success', 'warning', 'error'];

export class EventBus {
  #listeners = new Map();
  #onError;

  constructor({ onError = () => {} } = {}) {
    this.#onError = onError;
  }

  subscribe(pattern, listener) {
    const entry = { matches: this.#matcher(pattern), listener };
    const key = Symbol(String(pattern));
    this.#listeners.set(key, entry);
    return () => this.#listeners.delete(key);
  }

  publish(type, { source, payload = {}, severity = 'info', message = null } = {}) {
    if (!/^[a-z]+(\.[a-z-]+)+$/.test(type)) throw new TypeError(`Invalid event type “${type}”.`);
    const event = Object.freeze({ id: randomUUID(), type, at: Date.now(), source: source ?? { kind: 'application', id: 'git-workflow' }, severity, message, payload });
    for (const { matches, listener } of [...this.#listeners.values()]) {
      if (!matches(type)) continue;
      try {
        listener(event);
      } catch (error) {
        this.#onError(error, event);
      }
    }
    return event;
  }

  get size() {
    return this.#listeners.size;
  }

  clear() {
    this.#listeners.clear();
  }

  #matcher(pattern) {
    if (pattern === '*') return () => true;
    if (pattern.endsWith('.*')) return (type) => type.startsWith(pattern.slice(0, -1));
    return (type) => type === pattern;
  }
}
