import { toast } from '../ui.js';
import { showProblem, ws } from './api.js';

const REFRESH_MS = 150;
const EMPTY = { projects: [], executions: [], configurations: [], environments: [], docker: { status: 'unknown', available: false, message: '', recovery: [] }, terminals: [], jobs: [], notifications: [], activity: [], settings: null };
const QUIET = new Set(['notification.created', 'notification.updated']);

export const LIVE = new Set(['starting', 'running', 'stopping']);

export class WorkspaceStore {
  data = EMPTY;
  loaded = false;
  problem = null;
  #listeners = new Set();
  #eventListeners = new Set();
  #timer = null;
  #loading = null;
  #again = false;
  #pointerDown = false;
  #deferred = false;
  #active = () => true;

  listen(isActive) {
    this.#active = isActive;
    window.gitWorkflow.workspace.onEvents((events) => this.#receive(events));
    document.addEventListener('pointerdown', () => {
      this.#pointerDown = true;
    }, true);
    const released = () => {
      this.#pointerDown = false;
      if (!this.#deferred) return;
      this.#deferred = false;
      setTimeout(() => this.#notify(), 0);
    };
    for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, released, true);
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onEvent(listener) {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  reset() {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.data = EMPTY;
    this.loaded = false;
  }

  async refresh() {
    if (!this.#active()) return;
    if (this.#loading) {
      this.#again = true;
      return this.#loading;
    }
    this.#loading = this.#load();
    try {
      await this.#loading;
    } finally {
      this.#loading = null;
    }
    if (this.#again) {
      this.#again = false;
      await this.refresh();
    }
  }

  project(id) {
    return this.data.projects.find((entry) => entry.id === id) ?? null;
  }

  execution(id) {
    return this.data.executions.find((entry) => entry.id === id) ?? null;
  }

  latest(configurationId) {
    return this.data.executions.find((entry) => entry.configurationId === configurationId) ?? null;
  }

  failedRuns() {
    const latest = new Map();
    for (const entry of this.data.executions) {
      const key = entry.configurationId ?? entry.id;
      if (!latest.has(key)) latest.set(key, entry);
    }
    return [...latest.values()].filter((entry) => entry.state === 'failed');
  }

  configuration(id) {
    return this.data.configurations.find((entry) => entry.id === id) ?? null;
  }

  async #load() {
    try {
      const data = await ws('workspace.snapshot');
      if (!this.#active()) return;
      this.data = data;
      this.loaded = true;
      this.problem = null;
    } catch (error) {
      if (!this.#active()) return;
      this.problem = error;
    }
    this.#notify();
  }

  #notify() {
    if (this.#pointerDown) {
      this.#deferred = true;
      return;
    }
    for (const listener of [...this.#listeners]) listener(this.data);
  }

  #receive(events) {
    if (!this.#active()) return;
    for (const event of events) {
      if (event.type === 'notification.created' && event.payload.inApp) this.#toast(event.payload.notification);
      for (const listener of [...this.#eventListeners]) listener(event);
    }
    if (events.every((event) => QUIET.has(event.type) && event.type !== 'notification.created')) return this.#schedule(0);
    return this.#schedule(REFRESH_MS);
  }

  #toast({ severity, title, message }) {
    const kind = { error: 'error', success: 'success' }[severity] ?? 'info';
    toast(kind, title, { detail: message, timeout: severity === 'error' ? 12_000 : 5000 });
  }

  #schedule(delay) {
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      void this.refresh().catch(showProblem);
    }, delay);
  }
}
