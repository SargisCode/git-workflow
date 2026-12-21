import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { json } from '../core/database.js';
import { dockerError, validationError } from '../core/errors.js';
import { newId } from '../core/ids.js';
import { isSensitiveName, MASK, maskUrlCredentials } from '../core/redact.js';
import { describeCompose } from './compose-file.js';
import { dockerFailure } from './docker-errors.js';
import { followCommand, withDockerTime } from './docker-service.js';
import { jsonList } from './mapping.js';

const MAX_FILE = 2 * 1024 * 1024;
const PLAIN_REFERENCE = /^\$(\w+|\{\w+\})$/;
const OVERRIDES = { 'compose.yaml': ['compose.override.yaml', 'compose.override.yml'], 'compose.yml': ['compose.override.yml', 'compose.override.yaml'], 'docker-compose.yml': ['docker-compose.override.yml', 'docker-compose.override.yaml'], 'docker-compose.yaml': ['docker-compose.override.yaml', 'docker-compose.override.yml'] };
const NAME = /^[\w][\w.-]*$/;

const ACTIONS = {
  up: { label: 'Up', validate: true, args: (services) => ['up', '--detach', ...services] },
  start: { label: 'Start', args: (services) => ['start', ...services] },
  stop: { label: 'Stop', args: (services) => ['stop', ...services] },
  restart: { label: 'Restart', args: (services) => ['restart', ...services] },
  build: { label: 'Build', validate: true, args: (services) => ['build', ...services] },
  rebuild: { label: 'Rebuild', validate: true, args: (services) => ['build', '--no-cache', ...services] },
  pull: { label: 'Pull', validate: true, args: (services) => ['pull', ...services] },
  recreate: { label: 'Create again', validate: true, args: (services) => ['up', '--detach', '--force-recreate', ...services] },
  create: { label: 'Create', validate: true, args: (services) => ['create', ...services] },
  down: { label: 'Down', args: () => ['down'] },
};

export const COMPOSE_ACTIONS = Object.keys(ACTIONS);

export class ComposeService {
  #cli;
  #db;
  #jobs;
  #projects;
  #discovery;
  #settings;
  #yaml;

  constructor({ cli, db, jobs, projects, discovery, settings, yaml }) {
    this.#cli = cli;
    this.#db = db;
    this.#jobs = jobs;
    this.#projects = projects;
    this.#discovery = discovery;
    this.#settings = settings;
    this.#yaml = yaml;
  }

  discoverComposeProjects(projectId) {
    const project = this.#projects.getProject(projectId);
    const files = existsSync(project.path) ? this.#discovery.composeFiles(project.path, this.#settings.get('projects')) : [];
    const now = Date.now();
    this.#db.transaction(() => {
      for (const file of files) this.#db.run('INSERT INTO compose_projects (id, project_id, compose_file_path, active_profiles, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, compose_file_path) DO NOTHING', [newId(), projectId, file, '[]', now, now]);
    });
    return this.listComposeProjects(projectId);
  }

  listComposeProjects(projectId = null) {
    const rows = projectId ? this.#db.all('SELECT * FROM compose_projects WHERE project_id = ? ORDER BY compose_file_path', [projectId]) : this.#db.all('SELECT * FROM compose_projects ORDER BY compose_file_path');
    return rows.map((row) => this.#present(row));
  }

  getComposeProject(id) {
    return this.#present(this.#row(id));
  }

  updateComposeProject(id, { projectName, activeProfiles }) {
    const row = this.#row(id);
    const changes = { updated_at: Date.now() };
    if (projectName !== undefined) {
      if (projectName && !/^[a-z0-9][a-z0-9_-]*$/.test(projectName)) throw validationError('A Compose project name uses lowercase letters, digits, dashes and underscores.');
      changes.project_name = projectName || null;
    }
    if (activeProfiles) changes.active_profiles = JSON.stringify(this.#checked(activeProfiles, 'profile'));
    this.#db.update('compose_projects', row.id, changes);
    return this.getComposeProject(id);
  }

  async validateComposeFile(id, { profiles = null } = {}) {
    const row = this.#row(id);
    const result = await this.#cli.run([...this.#base(row, profiles), 'config', '--quiet'], { compose: true, tolerate: true, cwd: this.#directory(row) });
    const output = maskUrlCredentials(result.stderr.trim());
    const lines = output.split('\n').filter(Boolean);
    if (result.code === 0) return { valid: true, problems: [], warnings: lines };
    const failure = dockerFailure(result.stderr);
    return { valid: false, problems: ['cli-missing', 'engine-unavailable', 'invalid-context'].includes(failure.code) ? [failure.message] : lines.length ? lines : ['Docker Compose rejected the file without an explanation.'], warnings: [] };
  }

  async getConfiguration(id) {
    const row = this.#row(id);
    const result = await this.#cli.run([...this.#base(row), 'config', '--no-interpolate'], { compose: true, cwd: this.#directory(row), fallback: 'The Compose configuration is not valid.' });
    return maskUrlCredentials(this.#maskSecrets(result.stdout));
  }

  #maskSecrets(text) {
    const document = this.#yaml.parseDocument(text);
    if (document.errors.length) throw dockerError('invalid-configuration', 'The resolved Compose configuration could not be read, so it is not shown.', { diagnostics: document.errors[0].message });
    const conceal = (value) => value !== null && value !== '' && !PLAIN_REFERENCE.test(String(value));
    this.#yaml.visit(document, {
      Pair: (_key, { key, value }) => {
        if (isSensitiveName(String(key?.value ?? '')) && this.#yaml.isScalar(value) && conceal(value.value)) Object.assign(value, { value: MASK, source: undefined, type: undefined });
      },
      Scalar: (key, node) => {
        const [, name, value] = (typeof key === 'number' && /^([\w.-]+)=([^]*)$/.exec(String(node.value))) || [];
        if (name && isSensitiveName(name) && conceal(value)) Object.assign(node, { value: `${name}=${MASK}`, type: undefined });
      },
    });
    return String(document);
  }

  async listComposeServices(id, { profiles = null } = {}) {
    const row = this.#row(id);
    const definition = this.#definition(row);
    const result = await this.#cli.run([...this.#base(row, profiles), 'ps', '--all', '--format', 'json'], { compose: true, cwd: this.#directory(row), fallback: 'The services could not be listed.' });
    const containers = jsonList(result.stdout).map((entry) => ({
      id: entry.ID,
      name: entry.Name,
      service: entry.Service,
      state: entry.State,
      health: entry.Health || null,
      exitCode: entry.State === 'exited' ? entry.ExitCode : null,
      status: entry.Status,
      ports: (entry.Publishers ?? []).filter((port) => port.PublishedPort).map((port) => ({ hostPort: port.PublishedPort, containerPort: port.TargetPort, protocol: port.Protocol })),
    }));
    const declared = new Set(definition.services.map((service) => service.name));
    const extra = [...new Set(containers.map((container) => container.service))].filter((name) => !declared.has(name)).map((name) => ({ name, image: null, build: false, profiles: [], dependsOn: [], ports: [], volumes: [], networks: [], hasHealthCheck: false }));
    return [...definition.services, ...extra].map((service) => {
      const own = containers.filter((container) => container.service === service.name);
      return { ...service, containers: own, state: this.#serviceState(own) };
    });
  }

  async runAction(id, action, { services = [], profiles = null } = {}) {
    const row = this.#row(id);
    const definition = ACTIONS[action];
    if (!definition) throw validationError('Unknown Compose action.');
    this.#checked(services, 'service');
    if (definition.validate) {
      const check = await this.validateComposeFile(id, { profiles });
      if (!check.valid) throw dockerError('compose-invalid', 'The Compose configuration is not valid.', { component: row.compose_file_path, diagnostics: check.problems.join('\n'), problems: check.problems, recovery: ['Fix the reported lines, then validate again.'] });
    }
    const base = action === 'down' ? this.#base(row, ['*']) : this.#base(row, profiles);
    const command = this.#cli.compose([...base, ...definition.args(services)]);
    return this.#jobs.start({
      label: `${definition.label} ${this.#label(row)}${services.length ? ` (${services.join(', ')})` : ''}`,
      kind: `compose.${action}`,
      target: id,
      steps: [{ ...command, cwd: this.#directory(row) }],
      onFailure: (output) => dockerFailure(output, { component: this.#label(row), fallback: `“${definition.label}” failed for ${this.#label(row)}.` }),
    });
  }

  startComposeProject(id, options) {
    return this.runAction(id, 'up', options);
  }

  stopComposeProject(id, options) {
    return this.runAction(id, 'stop', options);
  }

  restartComposeProject(id, options) {
    return this.runAction(id, 'restart', options);
  }

  async describeDown(id) {
    const row = this.#row(id);
    const services = await this.listComposeServices(id, { profiles: ['*'] });
    const containers = services.flatMap((service) => service.containers);
    return { title: `Take down ${this.#label(row)}?`, consequences: [containers.length ? `${containers.length} container${containers.length === 1 ? ' is' : 's are'} stopped and removed: ${containers.map((entry) => entry.name).join(', ')}.` : 'It has no containers now.', 'The networks of this Compose project are removed.', 'Volumes and their data are kept.'] };
  }

  async execute(id, service, args) {
    const row = this.#row(id);
    this.#checked([service], 'service');
    return this.#jobs.start({ label: `${service}: ${maskUrlCredentials(args.join(' ')).slice(0, 80)}`, kind: 'compose.exec', target: id, steps: [{ ...this.#cli.compose([...this.#base(row), 'exec', '--no-TTY', service, ...args]), cwd: this.#directory(row) }] });
  }

  async serviceContainer(id, service) {
    const container = (await this.listComposeServices(id)).find((entry) => entry.name === service)?.containers.find((entry) => entry.state === 'running');
    if (!container) throw dockerError('not-running', `${service} is not running.`, { component: service, recovery: ['Start the service first.'] });
    return container;
  }

  async getComposeLogs(id, { services = [], tail = 300 } = {}) {
    const lines = [];
    const command = this.#logsCommand(this.#row(id), services, ['--tail', String(tail)]);
    await new Promise((resolve) => followCommand(command, (entries) => lines.push(...entries.map(withDockerTime)), resolve));
    return lines.sort((a, b) => a.at - b.at).map((line, index) => ({ ...line, seq: index + 1 }));
  }

  followComposeLogs(id, listener, { services = [], tail = 300, onEnd } = {}) {
    return followCommand(this.#logsCommand(this.#row(id), services, ['--follow', '--tail', String(tail)]), (lines) => listener(lines.map(withDockerTime)), onEnd);
  }

  async waitForServices(id, { services, profiles = null, requirement = 'ready', signal = null, timeout = 120_000 }) {
    const deadline = Date.now() + timeout;
    const wanted = new Set(services);
    const active = new Set(profiles ?? json(this.#row(id).active_profiles, []));
    let seenRunning = false;
    const isActive = (service) => !service.profiles.length || service.profiles.some((profile) => active.has(profile));
    for (;;) {
      signal?.throwIfAborted();
      const current = (await this.listComposeServices(id, { profiles })).filter((service) => (wanted.size ? wanted.has(service.name) : service.containers.length > 0 && isActive(service)));
      const failed = current.find((service) => service.containers.some((entry) => entry.health === 'unhealthy' || (entry.state === 'exited' && entry.exitCode !== 0) || entry.state === 'dead'));
      if (failed) return { ok: false, status: failed.containers.some((entry) => entry.health === 'unhealthy') ? 'unhealthy' : 'failed', detail: `${failed.name}: ${failed.containers.map((entry) => entry.status).join(', ')}` };
      const satisfied = (service) =>
        service.containers.length > 0 &&
        service.containers.every((entry) => {
          if (requirement === 'completed') return entry.state === 'exited';
          if (entry.state === 'exited') return true;
          return entry.state === 'running' && (requirement === 'started' || !entry.health || entry.health === 'healthy');
        });
      const complete = current.length > 0 && current.length >= wanted.size && current.every(satisfied);
      const unproven = requirement === 'ready' && current.some((service) => service.containers.some((entry) => entry.state === 'running' && !entry.health));
      const settled = complete && (seenRunning || !unproven);
      seenRunning = complete;
      if (settled) return { ok: true, status: requirement, detail: current.map((service) => `${service.name}: ${service.containers[0].status}`).join(', ') };
      if (Date.now() > deadline) return { ok: false, status: 'timeout', detail: current.filter((service) => !satisfied(service)).map((service) => `${service.name} is ${service.state}`).join(', ') || 'The services did not appear' };
      await delay(700, undefined, { signal: signal ?? undefined });
    }
  }

  #logsCommand(row, services, options) {
    this.#checked(services, 'service');
    return { ...this.#cli.compose([...this.#base(row), 'logs', '--no-color', '--timestamps', ...options, ...services]), cwd: this.#directory(row) };
  }

  #serviceState(containers) {
    if (!containers.length) return 'not-created';
    if (containers.some((entry) => entry.health === 'unhealthy')) return 'unhealthy';
    const states = new Set(containers.map((entry) => entry.state));
    if (states.size === 1) return [...states][0];
    return states.has('running') ? 'partial' : [...states][0];
  }

  #files(row) {
    const main = this.#file(row);
    const override = (OVERRIDES[path.basename(main)] ?? []).map((name) => path.join(path.dirname(main), name)).find((file) => existsSync(file));
    return override ? [main, override] : [main];
  }

  #file(row) {
    const project = this.#projects.getProject(row.project_id);
    return path.join(project.path, row.compose_file_path);
  }

  #directory(row) {
    const directory = path.dirname(this.#file(row));
    if (!existsSync(this.#file(row))) throw dockerError('compose-file-missing', `The Compose file no longer exists: ${this.#file(row)}`, { component: row.compose_file_path, recovery: ['Restore the file, or scan the project again.'] });
    return directory;
  }

  #base(row, profiles = null) {
    const active = profiles ?? json(row.active_profiles, []);
    for (const profile of active) if (profile !== '*' && !NAME.test(profile)) throw validationError(`“${profile}” is not a valid profile.`);
    return [...this.#files(row).flatMap((file) => ['--file', file]), ...(row.project_name ? ['--project-name', row.project_name] : []), ...active.flatMap((profile) => ['--profile', profile])];
  }

  #definition(row) {
    const merged = { services: [], profiles: [], volumes: [], networks: [], includes: [], name: null, problem: null };
    try {
      for (const file of this.#files(row)) {
        if (statSync(file).size > MAX_FILE) throw new Error('It is larger than 2 MB.');
        const described = describeCompose(this.#yaml.parse(readFileSync(file, 'utf8'), { merge: true, maxAliasCount: 1000 }));
        for (const service of described.services) {
          const index = merged.services.findIndex((entry) => entry.name === service.name);
          if (index === -1) merged.services.push(service);
          else merged.services[index] = this.#mergeService(merged.services[index], service);
        }
        for (const key of ['profiles', 'volumes', 'networks', 'includes']) merged[key] = [...new Set([...merged[key], ...described[key]])];
        merged.name = described.name ?? merged.name;
      }
    } catch (error) {
      merged.problem = `The Compose file could not be read: ${error.message.split('\n')[0]}`;
    }
    return merged;
  }

  #mergeService(base, extra) {
    const union = (key) => [...new Map([...base[key], ...extra[key]].map((entry) => [JSON.stringify(entry), entry])).values()];
    return { name: base.name, image: extra.image ?? base.image, build: base.build || extra.build, hasHealthCheck: base.hasHealthCheck || extra.hasHealthCheck, ...Object.fromEntries(['profiles', 'dependsOn', 'ports', 'volumes', 'networks'].map((key) => [key, union(key)])) };
  }

  #checked(values, what) {
    for (const value of values) if (!NAME.test(value)) throw validationError(`“${value}” is not a valid ${what} name.`);
    return values;
  }

  #label(row) {
    return row.project_name ?? this.#definition(row).name ?? path.basename(path.dirname(this.#file(row)));
  }

  #row(id) {
    const row = this.#db.get('SELECT * FROM compose_projects WHERE id = ?', [id]);
    if (!row) throw dockerError('compose-project-not-found', 'That Compose project is no longer registered.');
    return row;
  }

  #present(row) {
    const project = this.#projects.getProject(row.project_id);
    const { name, ...definition } = this.#definition(row);
    return { id: row.id, projectId: row.project_id, projectLabel: project.name, composeFilePath: row.compose_file_path, projectName: row.project_name, label: row.project_name ?? name ?? path.basename(path.dirname(path.join(project.path, row.compose_file_path))), exists: existsSync(path.join(project.path, row.compose_file_path)), activeProfiles: json(row.active_profiles, []), createdAt: row.created_at, updatedAt: row.updated_at, ...definition };
  }
}
