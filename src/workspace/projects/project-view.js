import { isLive } from '../run/states.js';

export function projectState({ project, configurations, executions }) {
  if (project.availabilityStatus !== 'available') return 'unavailable';
  const live = executions.filter((entry) => isLive(entry.state));
  if (live.length && live.every((entry) => entry.state === 'stopping')) return 'stopping';
  const required = configurations.filter((entry) => entry.isRequired && entry.enabled);
  const runningIds = new Set(live.filter((entry) => entry.state === 'running').map((entry) => entry.configurationId));
  const degraded = live.some((entry) => ['timeout', 'unhealthy'].includes(entry.readiness));
  const missing = required.some((entry) => !runningIds.has(entry.id));
  const running = live.some((entry) => entry.state === 'running');
  if (running && (missing || degraded)) return live.some((entry) => entry.state === 'starting') ? 'starting' : 'partial';
  if (live.some((entry) => entry.state === 'starting')) return 'starting';
  if (running) return 'running';
  const latest = new Map();
  for (const entry of executions) if (!latest.has(entry.configurationId ?? entry.id)) latest.set(entry.configurationId ?? entry.id, entry);
  return [...latest.values()].some((entry) => entry.state === 'failed' && entry.configurationId) ? 'failed' : 'not-running';
}

export class ProjectView {
  #projects;
  #configurations;
  #processes;

  constructor({ projects, configurations, processes }) {
    this.#projects = projects;
    this.#configurations = configurations;
    this.#processes = processes;
  }

  list() {
    return this.#projects.listProjects().map((project) => this.#compose(project));
  }

  get(id) {
    return this.#compose(this.#projects.getProject(id));
  }

  #compose(project) {
    const configurations = this.#configurations.listConfigurations(project.id);
    const executions = this.#processes.listExecutions({ projectId: project.id, limit: 50 });
    const live = executions.filter((entry) => isLive(entry.state));
    return { ...project, state: projectState({ project, configurations, executions }), running: live.length, configurationCount: configurations.length, lastActivityAt: Math.max(project.lastAccessedAt ?? 0, executions[0]?.startedAt ?? 0, project.createdAt) };
  }
}
