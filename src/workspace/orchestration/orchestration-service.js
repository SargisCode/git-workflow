import path from 'node:path';
import { describeError, orchestrationError } from '../core/errors.js';
import { waitUntilHealthy } from '../run/health.js';
import { LogBuffer } from '../run/log-store.js';
import { layers, withPrerequisites } from './graph.js';

const ACTIVE = new Set(['waiting', 'starting', 'started', 'ready', 'unhealthy', 'timeout', 'stopping']);
const UP = new Set(['started', 'ready', 'completed']);
const BAD = new Set(['failed', 'blocked', 'timeout', 'unhealthy']);
const INFRASTRUCTURE = new Set(['compose', 'container']);

const idleComponent = () => ({ state: 'idle', detail: null, error: null, executionId: null, blockedBy: null, startedAt: null });

const isSettled = (container) => container.state === 'running' || (container.state === 'exited' && container.exitCode === 0);

export class OrchestrationService {
  #store;
  #events;
  #projects;
  #configurations;
  #processes;
  #docker;
  #compose;
  #jobs;
  #env;
  #runs = new Map();

  constructor({ store, events, projects, configurations, processes, docker, compose, jobs, env }) {
    this.#store = store;
    this.#events = events;
    this.#projects = projects;
    this.#configurations = configurations;
    this.#processes = processes;
    this.#docker = docker;
    this.#compose = compose;
    this.#jobs = jobs;
    this.#env = env;
    events.subscribe('process.*', (event) => this.#processChanged(event));
    events.subscribe('container.*', (event) => this.#containerChanged(event));
    processes.useEnvironmentLayers((environmentId, componentId) => this.#layersOf(environmentId, componentId));
  }

  async createEnvironment(input) {
    const environment = await this.#store.create(input);
    this.#publish(environment, 'environment.created', { severity: 'debug' });
    return this.getEnvironment(environment.id);
  }

  async updateEnvironment(id, input) {
    this.#assertIdle(id);
    const environment = await this.#store.update(id, input);
    this.#publish(environment, 'environment.updated', { severity: 'debug' });
    return this.getEnvironment(id);
  }

  removeEnvironment(id) {
    const status = this.getEnvironmentStatus(id);
    if (status.components.some((component) => ACTIVE.has(component.state))) throw orchestrationError('environment-active', 'Stop the environment before you delete it.', { component: status.name });
    const environment = this.#store.remove(id);
    this.#runs.delete(id);
    this.#publish(environment, 'environment.deleted', { severity: 'debug' });
    return { deleted: true };
  }

  getEnvironment(id) {
    return { ...this.#store.get(id), status: this.getEnvironmentStatus(id) };
  }

  listEnvironments() {
    return this.#store.list().map((environment) => ({ ...environment, status: this.getEnvironmentStatus(environment.id) }));
  }

  validateEnvironment(id) {
    return this.#store.validate(this.#store.raw(id));
  }

  revealVariable(id, componentId, name) {
    return this.#store.revealVariable(id, componentId, name);
  }

  getDependencyGraph(id) {
    const environment = this.#store.raw(id);
    const edges = environment.dependencies.map((entry) => ({ source: entry.sourceId, target: entry.targetId, requirement: entry.requirement }));
    const { valid, problems } = this.#store.validate(environment);
    const circular = problems.some((problem) => problem.code === 'circular-dependency');
    const nodes = environment.components.map((component) => component.id);
    return { layers: circular ? [nodes] : layers(nodes, edges), edges, valid, problems, nodes: environment.components.map(({ id: nodeId, name, type, enabled }) => ({ id: nodeId, name, type, enabled })) };
  }

  getEnvironmentStatus(id) {
    const environment = this.#store.raw(id);
    const run = this.#run(id);
    const components = environment.components.map((component) => ({ id: component.id, name: component.name, type: component.type, enabled: component.enabled, ...(run.components.get(component.id) ?? idleComponent()) }));
    return { id, name: environment.name, state: this.#stateOf(run, components), busy: run.busy, startedAt: run.startedAt, components, canCleanUp: !run.busy && components.some((entry) => BAD.has(entry.state)) && components.some((entry) => UP.has(entry.state)) };
  }

  getEnvironmentLogs(id, limit) {
    this.#store.raw(id);
    return this.#run(id).log.tail(limit);
  }

  followEnvironmentLogs(id, listener) {
    return this.#run(id).log.subscribe(listener);
  }

  startEnvironment(id, { componentIds = null, profileId = null, ignorePorts = false } = {}) {
    const environment = this.#store.raw(id);
    const run = this.#run(id);
    this.#assertIdle(id);
    const { valid, problems } = this.#store.validate({ ...environment, components: environment.components.filter((component) => component.enabled || componentIds?.includes(component.id)), dependencies: environment.dependencies });
    const blocking = problems.filter((problem) => ['circular-dependency', 'empty'].includes(problem.code));
    if (!valid && blocking.length) throw orchestrationError(blocking[0].code, blocking[0].message, { component: environment.name });
    const selected = this.#select(environment, { componentIds, profileId });
    if (!selected.length) throw orchestrationError('nothing-to-start', 'No enabled component is selected.', { component: environment.name });
    run.busy = 'starting';
    run.controller = new AbortController();
    run.startedAt = Date.now();
    run.order = [];
    for (const component of selected) if (!UP.has(run.components.get(component.id)?.state)) run.components.set(component.id, { ...idleComponent(), state: 'waiting', executionId: run.components.get(component.id)?.executionId ?? null });
    run.log.system(`Starting ${selected.map((component) => component.name).join(', ')}`);
    this.#publish(environment, 'environment.starting', { message: `${environment.name} is starting` });
    run.promise = this.#start(environment, run, selected, { ignorePorts }).catch((error) => run.log.system(error.message, 'error'));
    return this.getEnvironmentStatus(id);
  }

  async settled(id) {
    await this.#run(id).promise;
    return this.getEnvironmentStatus(id);
  }

  async stopEnvironment(id, { componentIds = null, reason = 'user' } = {}) {
    const environment = this.#store.raw(id);
    const run = this.#run(id);
    if (run.busy === 'stopping') {
      await run.promise;
      return this.getEnvironmentStatus(id);
    }
    if (run.busy === 'starting') {
      run.controller.abort();
      await run.promise;
    }
    run.busy = 'stopping';
    run.promise = this.#stop(environment, run, { componentIds, reason })
      .then(() => this.#catchUp(environment, run))
      .finally(() => {
        run.busy = null;
      });
    this.#publish(environment, 'environment.updated', { severity: 'debug' });
    await run.promise;
    const status = this.getEnvironmentStatus(id);
    const failed = status.components.filter((component) => component.state === 'failed' && component.error?.code === 'cleanup-failed');
    if (!componentIds) this.#publish(environment, 'environment.stopped', { severity: failed.length ? 'error' : 'info', message: failed.length ? `${environment.name} stopped, but ${failed.map((entry) => entry.name).join(', ')} did not` : `${environment.name} stopped` });
    else this.#publish(environment, 'environment.updated', { severity: 'debug' });
    return status;
  }

  async restartEnvironment(id, options = {}) {
    await this.stopEnvironment(id, { componentIds: options.componentIds ?? null, reason: 'restart' });
    return this.startEnvironment(id, options);
  }

  retryFailed(id, options = {}) {
    const failed = this.getEnvironmentStatus(id).components.filter((component) => BAD.has(component.state) || component.state === 'cancelled');
    if (!failed.length) throw orchestrationError('nothing-to-retry', 'No component failed.');
    return this.startEnvironment(id, { ...options, componentIds: failed.map((component) => component.id) });
  }

  async restore() {
    for (const execution of this.#processes.listExecutions({ activeOnly: true })) {
      if (!execution.environmentId || !execution.componentId) continue;
      const run = this.#run(execution.environmentId);
      run.components.set(execution.componentId, { ...idleComponent(), state: execution.readiness === 'ready' ? 'ready' : 'started', executionId: execution.id, startedAt: execution.startedAt });
    }
  }

  async refreshInfrastructure(id) {
    const environment = this.#store.raw(id);
    const run = this.#run(id);
    if (run.busy || !this.#docker.lastStatus.available) return this.getEnvironmentStatus(id);
    await Promise.all(
      environment.components.filter((component) => INFRASTRUCTURE.has(component.type)).map(async (component) => {
        const running = await this.#infrastructureRunning(component).catch(() => null);
        if (running === null || run.busy) return;
        const current = run.components.get(component.id)?.state ?? 'idle';
        if (running && !UP.has(current)) run.components.set(component.id, { ...idleComponent(), state: 'ready', detail: 'Running' });
        else if (!running && UP.has(current) && current !== 'completed') run.components.set(component.id, { ...idleComponent(), state: 'stopped' });
      }),
    );
    return this.getEnvironmentStatus(id);
  }

  async shutdown() {
    const starting = [...this.#runs.values()].filter((run) => run.busy === 'starting');
    for (const run of starting) run.controller.abort();
    await Promise.allSettled(starting.map((run) => run.promise));
  }

  #select(environment, { componentIds, profileId }) {
    const edges = environment.dependencies.map((entry) => ({ source: entry.sourceId, target: entry.targetId }));
    let wanted = environment.components.filter((component) => component.enabled).map((component) => component.id);
    if (profileId) {
      const profile = environment.profiles.find((entry) => entry.id === profileId);
      if (!profile) throw orchestrationError('profile-not-found', 'That startup profile no longer exists.');
      wanted = profile.componentIds;
    }
    if (componentIds) wanted = componentIds;
    const all = withPrerequisites(wanted, edges);
    return environment.components.filter((component) => all.has(component.id));
  }

  async #start(environment, run, selected, options) {
    const milestones = new Map(selected.map((component) => [component.id, { started: Promise.withResolvers(), ready: Promise.withResolvers(), completed: Promise.withResolvers() }]));
    const shared = await this.#store.resolveVariables(environment.id, environment.variables).catch((error) => ({ error }));
    const launch = async (component) => {
      const own = milestones.get(component.id);
      const settle = (outcome) => {
        for (const entry of Object.values(own)) entry.resolve(outcome);
      };
      try {
        const blocked = await this.#awaitDependencies(environment, component, milestones, run);
        if (blocked) {
          this.#set(environment, run, component, { state: blocked.cancelled ? 'cancelled' : 'blocked', detail: blocked.detail, blockedBy: blocked.id ?? null });
          settle({ ok: false, detail: blocked.detail });
          return;
        }
        if (shared.error) throw shared.error;
        const outcome = await this.#startComponent(environment, run, component, { shared, onStarted: () => own.started.resolve({ ok: true }), onCompleted: (result) => own.completed.resolve(result), ...options });
        own.started.resolve({ ok: outcome.ok, detail: outcome.detail });
        own.ready.resolve(outcome);
        if (!outcome.deferred) own.completed.resolve(outcome.completed ? outcome : { ok: false, detail: `${component.name} keeps running, so it never completes` });
      } catch (error) {
        const cancelled = run.controller.signal.aborted;
        this.#set(environment, run, component, { state: cancelled ? 'cancelled' : 'failed', detail: cancelled ? 'Cancelled' : error.message, error: cancelled ? null : describeError(error) });
        settle({ ok: false, detail: error.message });
      }
    };
    await Promise.all(selected.map(launch));
    await this.#catchUp(environment, run);
    const failed = selected.filter((component) => BAD.has(run.components.get(component.id).state));
    run.busy = null;
    if (run.controller.signal.aborted) {
      run.log.system('The start was cancelled.', 'warning');
      this.#publish(environment, 'environment.updated', { severity: 'debug' });
    } else if (failed.length) {
      const names = failed.map((component) => component.name).join(', ');
      run.log.system(`Not everything started: ${names}`, 'error');
      if (environment.startupPolicy.onFailure === 'stop-started') await this.#cleanUp(environment, run, selected);
      this.#publish(environment, 'environment.failed', { severity: 'error', message: `${environment.name} did not start completely: ${names}`, payload: { componentIds: failed.map((component) => component.id) } });
    } else {
      run.log.system('Everything is ready.');
      this.#publish(environment, 'environment.ready', { severity: 'success', message: `${environment.name} is ready` });
    }
  }

  async #catchUp(environment, run) {
    while (run.hasMissedContainers) {
      run.hasMissedContainers = false;
      for (const component of environment.components) {
        const { state } = run.components.get(component.id) ?? idleComponent();
        if (INFRASTRUCTURE.has(component.type) && UP.has(state) && state !== 'completed') await this.#catchUpInfrastructure(environment, run, component);
      }
    }
    for (const component of environment.components) {
      const current = run.components.get(component.id);
      if (!current || current.state === 'completed' || !UP.has(current.state)) continue;
      if (!INFRASTRUCTURE.has(component.type) && current.executionId) this.#catchUpProcess(environment, run, component, current);
    }
  }

  async #catchUpInfrastructure(environment, run, component) {
    const containers = await this.#infrastructureContainers(component).catch(() => null);
    if (containers && !containers.every(isSettled)) this.#fail(environment, run, component, 'failed', 'Its containers stopped while the environment was starting');
  }

  #catchUpProcess(environment, run, component, current) {
    const recorded = this.#processes.isLive(current.executionId) ? current.executionId : this.#liveExecution(environment, component)?.id;
    if (!recorded) {
      const ended = this.#processes.getExecution(current.executionId);
      if (ended.state === 'exited') this.#set(environment, run, component, { state: 'completed', detail: 'Finished' });
      else this.#fail(environment, run, component, 'failed', ended.error?.message ?? 'It ended while the environment was starting');
      return;
    }
    const { readiness, healthDetail } = this.#processes.getExecution(recorded);
    if (readiness === 'ready') this.#set(environment, run, component, { state: 'ready', executionId: recorded });
    else this.#fail(environment, run, component, 'unhealthy', healthDetail ?? 'It ended and is being started again', null, { executionId: recorded });
  }

  #liveExecution(environment, component) {
    return this.#processes.listExecutions({ activeOnly: true }).find((entry) => entry.environmentId === environment.id && entry.componentId === component.id) ?? null;
  }

  async #layersOf(environmentId, componentId) {
    let environment;
    try {
      environment = this.#store.raw(environmentId);
    } catch {
      return null;
    }
    const component = environment.components.find((entry) => entry.id === componentId);
    if (!component) return null;
    return [await this.#store.resolveVariables(environmentId, environment.variables), await this.#store.resolveVariables(componentId, component.overrides.variables)];
  }

  async #cleanUp(environment, run, selected) {
    const started = run.order.filter((componentId) => selected.some((component) => component.id === componentId));
    if (!started.length) return;
    run.log.system('Stopping what this start had started, as the startup policy asks.', 'warning');
    run.busy = 'stopping';
    await this.#stop(environment, run, { componentIds: started, reason: 'startup-failure', keepFailures: true });
    await this.#catchUp(environment, run);
    run.busy = null;
  }

  async #awaitDependencies(environment, component, milestones, run) {
    const needed = environment.dependencies.filter((entry) => entry.targetId === component.id);
    const aborted = new Promise((resolve) => {
      if (run.controller.signal.aborted) resolve({ cancelled: true, detail: 'Cancelled' });
      run.controller.signal.addEventListener('abort', () => resolve({ cancelled: true, detail: 'Cancelled' }), { once: true });
    });
    const checks = needed.map(async (entry) => {
      const source = environment.components.find((item) => item.id === entry.sourceId);
      const outcome = await milestones.get(entry.sourceId)[entry.requirement].promise;
      if (!outcome.ok) throw Object.assign(new Error(), { blocked: { id: source.id, detail: `Not started, because “${source.name}” is not ${entry.requirement}${outcome.detail ? `: ${outcome.detail}` : ''}` } });
    });
    const all = Promise.all(checks).then(
      () => (run.controller.signal.aborted ? { cancelled: true, detail: 'Cancelled' } : null),
      (error) => error.blocked,
    );
    return Promise.race([all, aborted]);
  }

  async #startComponent(environment, run, component, context) {
    const current = run.components.get(component.id);
    if (UP.has(current?.state) && (await this.#stillUp(component, current))) return { ok: true, completed: current.state === 'completed', detail: current.detail };
    this.#set(environment, run, component, { ...idleComponent(), state: 'starting', startedAt: Date.now() });
    const start = { run: () => this.#startRun(environment, run, component, context), command: () => this.#startRun(environment, run, component, context), compose: () => this.#startCompose(environment, run, component, context), container: () => this.#startContainer(environment, run, component, context) }[component.type];
    return start();
  }

  async #previousExecution(environment, component) {
    this.#processes.cancelComponentRestarts(environment.id, component.id);
    const live = this.#liveExecution(environment, component);
    if (!live || live.readiness === 'ready') return live;
    await this.#processes.stopExecution(live.id, { reason: 'restart' });
    return null;
  }

  async #startRun(environment, run, component, { shared, ignorePorts, onStarted, onCompleted }) {
    const previous = await this.#previousExecution(environment, component);
    const own = await this.#store.resolveVariables(component.id, component.overrides.variables);
    const common = { ignorePorts, exitPolicy: environment.exitPolicy, environmentId: environment.id, componentId: component.id };
    const reused = previous ?? (component.type === 'run' ? this.#runningConfiguration(component) : null);
    const begin = () => (component.type === 'run' ? this.#processes.startExecution({ configurationId: component.referenceId, layers: [shared, own], ...common }) : this.#startCommand(component, [shared, own], common));
    const execution = reused ?? (await begin());
    if (!reused) run.order.push(component.id);
    const signal = run.controller.signal;
    this.#set(environment, run, component, { executionId: execution.id });
    void this.#processes.waitFor(execution.id, 'completed').then((result) => onCompleted({ ok: result.ok, detail: result.detail }));
    const started = await this.#processes.waitFor(execution.id, 'started', { signal });
    signal.throwIfAborted();
    const isTask = component.type === 'run' ? this.#configurations.getConfiguration(component.referenceId).type === 'task' : false;
    if (!started.ok && started.status !== 'exited') return this.#fail(environment, run, component, 'failed', started.detail);
    onStarted();
    if (isTask) {
      this.#set(environment, run, component, { state: 'started', detail: 'Running' });
      const result = await this.#processes.waitFor(execution.id, 'completed', { signal });
      signal.throwIfAborted();
      if (!result.ok) return this.#fail(environment, run, component, 'failed', result.detail);
      this.#set(environment, run, component, { state: 'completed', detail: 'Finished' });
      return { ok: true, completed: true, detail: 'Finished' };
    }
    this.#set(environment, run, component, { state: 'started', detail: 'Started, waiting until it is ready' });
    const ready = await this.#processes.waitFor(execution.id, 'ready', { signal });
    signal.throwIfAborted();
    if (!ready.ok && ready.status === 'exited') {
      this.#set(environment, run, component, { state: 'completed', detail: 'Finished' });
      return { ok: true, completed: true, detail: 'Finished' };
    }
    if (!ready.ok) return this.#fail(environment, run, component, ready.status === 'timeout' ? 'timeout' : ready.status === 'unhealthy' ? 'unhealthy' : 'failed', ready.detail);
    if (!this.#processes.isLive(execution.id)) return this.#fail(environment, run, component, 'failed', 'It ended right after it started');
    const outcome = await this.#extraHealth(environment, run, component, () => this.#processes.isLive(execution.id), ready.detail);
    return { ...outcome, deferred: true };
  }

  #runningConfiguration(component) {
    return this.#processes.listExecutions({ activeOnly: true }).find((entry) => entry.configurationId === component.referenceId) ?? null;
  }

  #startCommand(component, [shared, own], common) {
    const { command } = component.overrides;
    const project = command.projectId ? this.#projects.getProject(command.projectId) : null;
    const { exitPolicy, ...rest } = common;
    return this.#processes.startOnce({ project, cwd: path.resolve(project?.path ?? '/', command.workingDirectory || '.'), executable: command.executable, args: command.arguments, name: component.name, expectedPorts: command.expectedPorts, variables: { values: { ...shared.values, ...own.values }, secretNames: new Set([...shared.secretNames, ...own.secretNames]) }, isService: true, exitPolicy, ...rest });
  }

  async #startCompose(environment, run, component, { onStarted }) {
    const { services, profiles } = component.overrides;
    const { signal } = run.controller;
    const wasRunning = (await this.#composeContainers(component).catch(() => [])).some((container) => container.state === 'running');
    const job = await this.#compose.startComposeProject(component.referenceId, { services, profiles: profiles.length ? profiles : null });
    if (!wasRunning) run.order.push(component.id);
    const finished = await this.#jobs.wait(job.id, { signal });
    signal.throwIfAborted();
    if (finished.state !== 'succeeded') return this.#fail(environment, run, component, 'failed', finished.error?.message ?? 'Docker Compose failed', finished.error);
    this.#set(environment, run, component, { state: 'started', detail: 'Containers started, waiting until they are ready' });
    onStarted();
    const ready = await this.#compose.waitForServices(component.referenceId, { services, profiles: profiles.length ? profiles : null, signal, timeout: environment.startupPolicy.timeout });
    if (!ready.ok) return this.#fail(environment, run, component, ready.status, ready.detail);
    return this.#extraHealth(environment, run, component, () => true, ready.detail);
  }

  async #startContainer(environment, run, component, { onStarted }) {
    const { signal } = run.controller;
    const before = await this.#docker.containerHealth(component.referenceId);
    if (!before) return this.#fail(environment, run, component, 'failed', `The container ${component.referenceId} does not exist`);
    if (before.state !== 'running') {
      await this.#docker.startContainer(component.referenceId);
      run.order.push(component.id);
    }
    signal.throwIfAborted();
    this.#set(environment, run, component, { state: 'started', detail: 'Container started' });
    onStarted();
    const check = { type: 'docker', container: component.referenceId, initialDelay: 0, interval: 700, timeout: 5000, maxAttempts: 10_000 };
    const outcome = await waitUntilHealthy(check, { containerHealth: (name) => this.#docker.containerHealth(name) }, { signal, timeout: environment.startupPolicy.timeout });
    signal.throwIfAborted();
    if (outcome.status !== 'ready') return this.#fail(environment, run, component, outcome.status, outcome.detail);
    return this.#extraHealth(environment, run, component, () => true, outcome.detail);
  }

  async #extraHealth(environment, run, component, isAlive, detail) {
    const check = component.overrides.healthCheck;
    if (check) {
      const { signal } = run.controller;
      const outcome = await waitUntilHealthy(check, { cwd: this.#directoryOf(component), env: this.#env, isAlive, containerHealth: (name) => this.#docker.containerHealth(name) }, { signal, timeout: environment.startupPolicy.timeout });
      signal.throwIfAborted();
      if (outcome.status !== 'ready') return this.#fail(environment, run, component, outcome.status, outcome.detail);
      detail = outcome.detail;
    }
    this.#set(environment, run, component, { state: 'ready', detail });
    return { ok: true, completed: false, detail };
  }

  #directoryOf(component) {
    const projectId = this.#projectOf(component);
    return projectId ? this.#projects.getProject(projectId).path : undefined;
  }

  #projectOf(component) {
    if (component.type === 'run') return this.#configurations.getConfiguration(component.referenceId).projectId;
    if (component.type === 'compose') return this.#compose.getComposeProject(component.referenceId).projectId;
    return component.overrides.command?.projectId ?? null;
  }

  #fail(environment, run, component, state, detail, error = null, extra = {}) {
    const codes = { timeout: 'health-check-timeout', unhealthy: 'health-check-failed' };
    this.#set(environment, run, component, { ...extra, state, detail, error: error ?? describeError(orchestrationError(codes[state] ?? 'startup-failure', detail.startsWith(component.name) ? detail : `${component.name}: ${detail}`, { component: component.name, recovery: ['Read its log, fix the cause, then retry the failed components.'] })) });
    return { ok: false, completed: false, detail };
  }

  async #stop(environment, run, { componentIds, reason, keepFailures = false }) {
    const edges = environment.dependencies.map((entry) => ({ source: entry.sourceId, target: entry.targetId }));
    const wanted = new Set(componentIds ?? environment.components.map((component) => component.id));
    const order = layers(environment.components.map((component) => component.id), edges).reverse();
    for (const layer of order) {
      await Promise.all(
        layer.filter((componentId) => wanted.has(componentId)).map((componentId) => {
          const component = environment.components.find((entry) => entry.id === componentId);
          const keep = !componentIds && environment.shutdownPolicy === 'keep-infrastructure' && INFRASTRUCTURE.has(component.type);
          return keep ? this.#keep(run, component) : this.#stopComponent(environment, run, component, { reason, keepFailures });
        }),
      );
    }
  }

  #keep(run, component) {
    if (UP.has(run.components.get(component.id)?.state)) run.log.system(`${component.name} keeps running, as the shutdown policy asks.`);
  }

  async #stopComponent(environment, run, component, { reason, keepFailures }) {
    this.#processes.cancelComponentRestarts(environment.id, component.id);
    const current = run.components.get(component.id) ?? idleComponent();
    if (keepFailures && BAD.has(current.state) && current.state !== 'unhealthy' && current.state !== 'timeout') return;
    const live = current.executionId && this.#processes.isLive(current.executionId);
    const touched = ACTIVE.has(current.state) || BAD.has(current.state) || current.state === 'cancelled';
    if (!live && !(INFRASTRUCTURE.has(component.type) && (touched || (await this.#infrastructureRunning(component).catch(() => false))))) {
      if (current.state !== 'idle') this.#set(environment, run, component, { ...idleComponent(), state: 'stopped' });
      return;
    }
    this.#set(environment, run, component, { state: 'stopping', detail: null });
    try {
      if (live) await this.#processes.stopExecution(current.executionId, { reason });
      else if (component.type === 'container') await this.#docker.stopContainer(component.referenceId);
      else if (component.type === 'compose') {
        const job = await this.#compose.stopComposeProject(component.referenceId, { services: component.overrides.services, profiles: component.overrides.profiles.length ? component.overrides.profiles : null });
        const finished = await this.#jobs.wait(job.id);
        if (finished.state !== 'succeeded') throw orchestrationError('cleanup-failed', finished.error?.message ?? 'Docker Compose could not stop the services.', { component: component.name });
      }
      this.#set(environment, run, component, { ...idleComponent(), state: 'stopped' });
    } catch (error) {
      this.#set(environment, run, component, { state: 'failed', detail: error.message, error: { ...describeError(error), code: 'cleanup-failed' } });
    }
  }

  async #stillUp(component, current) {
    if (current.state === 'completed') return true;
    if (INFRASTRUCTURE.has(component.type)) return this.#infrastructureRunning(component).catch(() => false);
    return Boolean(current.executionId && this.#processes.isLive(current.executionId));
  }

  async #infrastructureRunning(component) {
    const containers = await this.#infrastructureContainers(component);
    return containers.some((container) => container.state === 'running') && containers.every(isSettled);
  }

  async #infrastructureContainers(component) {
    if (component.type === 'container') return [{ state: (await this.#docker.containerHealth(component.referenceId))?.state ?? 'missing' }];
    const services = await this.#composeServices(component);
    return services.length ? services.flatMap((service) => (service.containers.length ? service.containers : [{ state: 'missing' }])) : [{ state: 'missing' }];
  }

  async #composeServices(component) {
    const { services, profiles } = component.overrides;
    const all = await this.#compose.listComposeServices(component.referenceId, { profiles: profiles.length ? profiles : null });
    return services.length ? all.filter((service) => services.includes(service.name)) : all.filter((service) => service.containers.length);
  }

  async #composeContainers(component) {
    return (await this.#composeServices(component)).flatMap((service) => service.containers);
  }

  #processChanged(event) {
    for (const [environmentId, run] of this.#runs) {
      for (const [componentId, current] of run.components) {
        const own = event.payload.environmentId === environmentId && event.payload.componentId === componentId;
        if (own || current.executionId === event.payload.executionId) this.#componentProcessChanged(event, { environmentId, run, componentId, current });
      }
    }
  }

  #componentProcessChanged(event, { environmentId, run, componentId, current }) {
    const { executionId } = event.payload;
    if (run.busy) return;
    let environment;
    try {
      environment = this.#store.raw(environmentId);
    } catch {
      return;
    }
    const component = environment.components.find((entry) => entry.id === componentId);
    if (!component) return;
    const change = {
      'process.failed': { state: 'failed', detail: event.message },
      'process.lost': { state: 'stopped', detail: event.message },
      'process.stopped': { state: 'stopped', detail: null },
      'process.exited': { state: 'completed', detail: 'Finished' },
      'process.unhealthy': { state: 'unhealthy', detail: event.payload.detail },
      'process.ready': { state: 'ready', detail: null, error: null },
    }[event.type];
    if (!change) return;
    if (event.type === 'process.ready') this.#set(environment, run, component, { ...change, executionId });
    else if (current.executionId === executionId) this.#set(environment, run, component, change);
  }

  #containerChanged(event) {
    if (event.type === 'container.started') return;
    for (const [id, run] of this.#runs) {
      if (run.busy) {
        run.hasMissedContainers = true;
        continue;
      }
      let environment;
      try {
        environment = this.#store.raw(id);
      } catch {
        continue;
      }
      const hit = environment.components.some((component) => INFRASTRUCTURE.has(component.type) && UP.has(run.components.get(component.id)?.state));
      if (hit) void this.refreshInfrastructure(id).then(() => this.#publish(environment, 'environment.updated', { severity: 'debug' })).catch(() => {});
    }
  }

  #run(id) {
    if (!this.#runs.has(id)) this.#runs.set(id, { busy: null, controller: null, promise: Promise.resolve(), startedAt: null, components: new Map(), order: [], hasMissedContainers: false, log: new LogBuffer({ limit: 2000 }) });
    return this.#runs.get(id);
  }

  #assertIdle(id) {
    const { busy } = this.#run(id);
    if (busy) throw orchestrationError('environment-busy', `The environment is ${busy}.`, { recovery: ['Wait until it finishes, or stop it.'] });
  }

  #set(environment, run, component, changes) {
    const previous = run.components.get(component.id) ?? idleComponent();
    const next = { ...previous, ...changes };
    if (['starting', 'started', 'ready', 'stopping', 'stopped', 'completed'].includes(next.state) && changes.error === undefined) next.error = null;
    run.components.set(component.id, next);
    if (previous.state !== next.state) run.log.system(`${component.name}: ${next.state}${next.detail ? ` (${next.detail})` : ''}`, BAD.has(next.state) ? 'error' : 'info');
    this.#publish(environment, 'environment.updated', { severity: 'debug', payload: { componentId: component.id } });
  }

  #stateOf(run, components) {
    if (run.busy) return run.busy;
    const relevant = components.filter((component) => component.enabled || component.state !== 'idle');
    const up = relevant.filter((component) => UP.has(component.state));
    const bad = relevant.filter((component) => BAD.has(component.state));
    const running = up.filter((component) => component.state !== 'completed');
    if (bad.length) return running.length ? 'partial' : 'failed';
    if (running.length) return up.length === relevant.length ? 'ready' : 'partial';
    return relevant.some((component) => component.state === 'stopped' || component.state === 'completed') ? 'stopped' : 'idle';
  }

  #publish(environment, type, { severity = 'info', message = null, payload = {} } = {}) {
    this.#events.publish(type, { source: { kind: 'environment', id: environment.id, name: environment.name }, severity, message, payload: { environmentId: environment.id, ...payload } });
  }
}
