import { ws } from './api.js';

const FRESH_MS = 15_000;
const AT_ONCE = 4;

export class GitStates {
  #app;
  #known = new Map();
  #generation = 0;

  constructor(app) {
    this.#app = app;
  }

  reset() {
    this.#generation += 1;
    this.#known.clear();
  }

  get(project) {
    return this.#known.get(project.path)?.value;
  }

  async load(projects, { force = false } = {}) {
    const wanted = projects.filter((project) => project.metadata.isGitRepository && project.availabilityStatus === 'available' && this.#isStale(project, force));
    const queue = [...wanted];
    const work = async () => {
      for (let project = queue.shift(); project; project = queue.shift()) await this.#read(project);
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    return wanted.length > 0;
  }

  #isStale(project, force) {
    const known = this.#known.get(project.path);
    if (!known) return true;
    return !known.loading && (force || Date.now() - known.at >= FRESH_MS);
  }

  async #read(project) {
    const generation = this.#generation;
    this.#known.set(project.path, { at: Date.now(), loading: true, value: this.get(project) });
    const value = await ws('projects.git', { id: project.id }).catch(() => null);
    if (generation === this.#generation && !this.#app.locked) this.#known.set(project.path, { at: Date.now(), loading: false, value });
  }
}

export function changeCount(git) {
  const { staged = 0, unstaged = 0, untracked = 0, conflicted = 0 } = git?.changes ?? {};
  return staged + unstaged + untracked + conflicted;
}

export function changeText(git) {
  const { staged, unstaged, untracked, conflicted } = git.changes ?? {};
  return [[conflicted, 'in conflict'], [staged, 'staged'], [unstaged, 'changed'], [untracked, 'new']].filter(([count]) => count).map(([count, label]) => `${count} ${label}`).join(', ') || 'No changes';
}

export function syncText(git) {
  if (!git.upstream) return 'No upstream';
  if (!git.ahead && !git.behind) return 'Up to date with the upstream';
  return [git.ahead ? `${git.ahead} to push` : null, git.behind ? `${git.behind} to pull` : null].filter(Boolean).join(', ');
}
