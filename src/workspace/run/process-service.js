import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { displayCommand } from '../core/command-line.js';
import { json } from '../core/database.js';
import { describeError, processError, WorkspaceError } from '../core/errors.js';
import { findExecutable } from '../core/executables.js';
import { newId } from '../core/ids.js';
import { maskUrlCredentials, Redactor } from '../core/redact.js';
import { sameProcess } from '../platform/process-control.js';
import { descendants } from '../platform/process-table.js';
import { resolveEnvironment } from './environment.js';
import { evaluateHealth, waitUntilHealthy } from './health.js';
import { LineAssembler } from './log-lines.js';
import { LogFileTail } from './log-file.js';
import { isLive, StateMachine } from './states.js';

const STABLE_AFTER_MS = 60_000;
const MAX_RESTART_DELAY = 60_000;
const HEALTH_RECHECK_MS = 15_000;
const UNHEALTHY_AFTER = 3;
const KEPT_IN_MEMORY = 50;

const spawnFailure = (error, spec) => {
  if (error instanceof WorkspaceError) return error;
  const known = {
    ENOENT: ['executable-not-found', `“${spec.executable}” was not found.`, ['Check the program’s name, or install it.']],
    EACCES: ['permission-denied', `You don’t have permission to run “${spec.executable}”.`, ['Make the file executable, for example with chmod +x.']],
    E2BIG: ['invalid-arguments', 'The arguments or environment variables are too long.', []],
  }[error.code];
  const [code, message, recovery] = known ?? ['start-failed', 'The process could not be started.', []];
  return processError(code, message, { component: spec.name, command: spec.command, diagnostics: error.message, recovery });
};

export class ProcessService {
  #db;
  #events;
  #settings;
  #platform;
  #control;
  #configurations;
  #terminals;
  #ports;
  #logs;
  #supervisor;
  #env;
  #containerHealth;
  #executions = new Map();
  #reserved = new Set();
  #restartTimers = new Map();
  #restarting = new Map();
  #environmentLayers = null;
  #stopping = false;
  #closed = false;

  constructor({ db, events, settings, platform, control, configurations, terminals, ports, logs, supervisor, env, containerHealth = async () => null }) {
    this.#db = db;
    this.#events = events;
    this.#settings = settings;
    this.#platform = platform;
    this.#control = control;
    this.#configurations = configurations;
    this.#terminals = terminals;
    this.#ports = ports;
    this.#logs = logs;
    this.#supervisor = supervisor;
    this.#env = env;
    this.#containerHealth = containerHealth;
    this.#ports.addOwnerLookup(() => this.#portOwners());
  }

  useEnvironmentLayers(resolve) {
    this.#environmentLayers = resolve;
  }

  async startExecution({ configurationId, ignorePorts = false, layers = [], exitPolicy = 'inherit', environmentId = null, componentId = null, restart = null, isCancelled = () => false }) {
    this.#assertOpen();
    const spec = await this.#configurations.executionSpec(configurationId);
    if (!spec.allowMultipleInstances) {
      const running = this.#live().find((entry) => entry.spec.configurationId === configurationId);
      if (running || this.#reserved.has(configurationId)) throw processError('already-running', `“${spec.name}” is already running.`, { component: spec.name, data: { executionId: running?.id ?? null }, recovery: ['Restart it, or allow several instances in its settings.'] });
    }
    this.#reserved.add(configurationId);
    try {
      return await this.#begin({ ...spec, shutdownPolicy: exitPolicy === 'inherit' ? spec.shutdownPolicy : exitPolicy, layers: [spec.variables, ...layers], environmentId, componentId, isService: spec.type !== 'task' }, { ignorePorts, restart, isCancelled });
    } finally {
      this.#reserved.delete(configurationId);
    }
  }

  async startOnce({ project = null, cwd, executable, args = [], variables = { values: {}, secretNames: new Set() }, interactive = false, name = null, ignorePorts = false, expectedPorts = [], healthCheck = null, exitPolicy = 'stop', environmentId = null, componentId = null, isService = false, restart = null }) {
    this.#assertOpen();
    const settings = this.#settings.get('processes');
    const spec = {
      configurationId: null,
      project,
      name: name ?? maskUrlCredentials(displayCommand(executable, args)).slice(0, 80),
      isNameDerived: name === null,
      cwd: cwd ?? project?.path,
      executable,
      arguments: args,
      layers: [variables],
      environmentFilePath: null,
      startupMode: interactive ? 'interactive' : 'non-interactive',
      restartPolicy: { mode: 'never', maxRestarts: 1, delay: 1000 },
      startupTimeout: settings.startupTimeout,
      shutdownTimeout: settings.shutdownTimeout,
      shutdownPolicy: exitPolicy,
      expectedPorts,
      healthCheck,
      preRunCommands: [],
      postRunCommands: [],
      environmentId,
      componentId,
      isService,
    };
    return this.#begin(spec, { ignorePorts, restart });
  }

  async stopExecution(id, { reason = 'user', force = null } = {}) {
    this.#cancelRestart(id);
    const execution = this.#active(id);
    if (execution.machine.state === 'stopping') return execution.stopPromise;
    execution.terminationReason = reason;
    this.#transition(execution, 'stopping');
    execution.abort.abort();
    execution.stopPromise = this.#performStop(execution, { grace: execution.spec.shutdownTimeout, force: force ?? this.#settings.get('processes').forceAfterTimeout });
    return execution.stopPromise;
  }

  async terminateExecution(id, { reason = 'terminated' } = {}) {
    this.#cancelRestart(id);
    const execution = this.#active(id);
    execution.terminationReason = reason;
    if (execution.machine.state !== 'stopping') this.#transition(execution, 'stopping');
    execution.abort.abort();
    execution.stopPromise = this.#performStop(execution, { grace: 0, force: true, immediately: true });
    return execution.stopPromise;
  }

  restartExecution(id, { ignorePorts = false } = {}) {
    if (!this.#restarting.has(id)) this.#restarting.set(id, this.#restart(id, ignorePorts).finally(() => this.#restarting.delete(id)));
    return this.#restarting.get(id);
  }

  async #restart(id, ignorePorts) {
    const previous = this.#find(id);
    const successor = this.#live().find((entry) => entry.restart?.of === id);
    if (successor && !previous.spec.configurationId) throw processError('already-running', `“${successor.spec.name}” was already started again.`, { component: successor.spec.name, data: { executionId: successor.id } });
    if (isLive(previous.machine.state)) {
      await this.stopExecution(id, { reason: 'restart' });
      await previous.done;
    }
    this.#cancelRestart(id);
    return this.#again(previous, { of: id, count: 0, manual: true }, ignorePorts);
  }

  async stopAll({ reason = 'user', filter = () => true } = {}) {
    this.cancelRestarts(filter);
    const targets = this.#live().filter(filter);
    const results = await Promise.allSettled(targets.map((entry) => this.stopExecution(entry.id, { reason })));
    return { stopped: results.filter((entry) => entry.status === 'fulfilled').length, failed: results.filter((entry) => entry.status === 'rejected').map((entry) => describeError(entry.reason)) };
  }

  writeInput(id, data) {
    const execution = this.#active(id);
    if (execution.terminalSessionId) return this.#terminals.writeInput(execution.terminalSessionId, data);
    if (!execution.child?.stdin?.writable) throw processError('no-input', 'This process does not read input.', { component: execution.spec.name, recovery: ['Use the interactive startup mode for programs that ask questions.'] });
    execution.child.stdin.write(data);
    return true;
  }

  getExecution(id) {
    const live = this.#executions.get(id);
    if (live) return this.#describe(live);
    const row = this.#db.get('SELECT * FROM executions WHERE id = ?', [id]);
    if (!row) throw processError('execution-not-found', 'That execution is no longer recorded.');
    return this.#fromRow(row);
  }

  listExecutions({ limit = 200, projectId = null, configurationId = null, activeOnly = false } = {}) {
    if (activeOnly) return this.#live().map((entry) => this.#describe(entry));
    const where = [];
    const params = [];
    if (projectId) (where.push('project_id = ?'), params.push(projectId));
    if (configurationId) (where.push('run_configuration_id = ?'), params.push(configurationId));
    const rows = this.#db.all(`SELECT * FROM executions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, rowid DESC LIMIT ?`, [...params, limit]);
    return rows.map((row) => (this.#executions.has(row.id) ? this.#describe(this.#executions.get(row.id)) : this.#fromRow(row)));
  }

  clearHistory() {
    const live = new Set(this.#live().map((entry) => entry.id));
    for (const row of this.#db.all('SELECT id FROM executions')) if (!live.has(row.id)) this.#forget(row.id);
    return true;
  }

  getExecutionLogs(id, limit) {
    const live = this.#executions.get(id);
    return live ? live.log.tail(limit) : this.#logs.read(id, limit);
  }

  followLogs(id, listener) {
    const execution = this.#executions.get(id);
    return execution ? execution.log.subscribe(listener) : () => {};
  }

  isLive(id) {
    const execution = this.#executions.get(id);
    return Boolean(execution && isLive(execution.machine.state));
  }

  async waitFor(id, milestone, { signal = null } = {}) {
    const execution = this.#find(id);
    if (milestone === 'ready' && execution.machine.state === 'running' && execution.readiness === 'ready') return { ok: true, status: 'ready', detail: execution.healthDetail };
    const promise = execution.milestones[milestone].promise;
    if (!signal) return promise;
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve({ ok: false, status: 'cancelled', detail: 'Cancelled' });
      if (signal.aborted) onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([promise, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async metrics() {
    const live = this.#live().filter((entry) => entry.pid);
    if (!live.length) return [];
    const table = await this.#platform.processes();
    return live.map((execution) => {
      const root = table.get(execution.pid);
      const foreign = !this.#isOwnChild(execution) && execution.identity && !sameProcess(root, execution.identity.startedAt);
      if (foreign) return { executionId: execution.id, pid: execution.pid, parentPid: null, cpu: null, memory: 0, processes: [] };
      const tree = descendants(table, execution.pid, { groups: this.#platform.detached });
      execution.known = tree.map(({ pid, startedAt }) => ({ pid, startedAt }));
      const cpu = tree.some((entry) => entry.cpu === null) ? null : tree.reduce((sum, entry) => sum + entry.cpu, 0);
      return { executionId: execution.id, pid: execution.pid, parentPid: root?.ppid ?? null, cpu, memory: tree.reduce((sum, entry) => sum + entry.memory, 0), processes: tree.map(({ pid, ppid, cpu: own, memory, command }) => ({ pid, ppid, cpu: own, memory, command })) };
    });
  }

  async reconcile() {
    const rows = this.#db.all("SELECT * FROM executions WHERE status IN ('starting', 'running', 'stopping', 'unknown') AND stopped_at IS NULL");
    const table = rows.length ? await this.#platform.processes() : new Map();
    const results = [];
    for (const row of rows) {
      const metadata = json(row.runtime_metadata, {});
      const supervised = metadata.mode === 'supervised' ? this.#supervisor.status(row.id) : null;
      const identity = json(row.process_identity, null);
      const pid = row.pid ?? supervised?.pid ?? null;
      const alive = pid !== null && !supervised?.endedAt && sameProcess(table.get(pid), identity?.startedAt);
      if (alive) results.push(this.#adopt(row, metadata, pid, identity));
      else results.push(this.#closeRecord(row, supervised));
    }
    this.#prune();
    return results;
  }

  async shutdown() {
    this.#stopping = true;
    this.cancelRestarts();
    const keep = this.#live().filter((entry) => entry.supervised && entry.machine.state !== 'stopping' && (entry.pid || entry.isSpawning));
    const result = await this.stopAll({ reason: 'application-exit', filter: (entry) => !keep.includes(entry) });
    for (const execution of keep) {
      await execution.spawned.promise;
      if (execution.pid && !execution.identity) await this.#identify(execution);
      execution.abort.abort();
      clearTimeout(execution.healthTimer);
      execution.unwatch?.();
      await execution.tail?.stop();
    }
    await Promise.allSettled([...this.#executions.values()].flatMap((execution) => [...execution.steps]));
    for (const execution of this.#executions.values()) execution.log.flushSync();
    this.#closed = true;
    return { ...result, kept: keep.filter((entry) => isLive(entry.machine.state)).length };
  }

  shutdownNow() {
    this.#stopping = true;
    this.cancelRestarts();
    for (const execution of this.#executions.values()) {
      clearTimeout(execution.healthTimer);
      execution.unwatch?.();
      const isKept = execution.supervised && (execution.pid || execution.isSpawning);
      if (!isKept) execution.abort.abort();
      const own = isLive(execution.machine.state) && this.#isOwnChild(execution) ? (execution.pid ?? execution.child?.pid) : null;
      for (const pid of [own, execution.stepPid]) if (pid) this.#platform.signal([{ pid, pgid: pid }], { rootPid: pid });
      execution.log.flushSync();
    }
    this.#closed = true;
  }

  quitPlan() {
    const live = this.#live();
    const kept = live.filter((entry) => entry.supervised && entry.machine.state !== 'stopping');
    return { stops: live.filter((entry) => !kept.includes(entry)).map((entry) => entry.spec.name), keeps: kept.map((entry) => entry.spec.name) };
  }

  async #begin(spec, { ignorePorts, restart, isCancelled = () => false }) {
    const limit = this.#settings.get('processes').maxConcurrent;
    if (this.#live().length >= limit) throw processError('too-many-processes', `${limit} processes are already running, which is the configured limit.`, { recovery: ['Stop a process, or raise the limit in Settings → Processes.'] });
    this.#checkDirectory(spec);
    const environment = resolveEnvironment({ inherited: this.#env, file: spec.environmentFilePath, cwd: spec.cwd, layers: spec.layers });
    spec.command = new Redactor(environment.sensitive).redact(displayCommand(spec.executable, spec.arguments));
    if (spec.isNameDerived) spec.name = new Redactor(environment.sensitive).redact(displayCommand(spec.executable, spec.arguments)).slice(0, 80);
    if (!ignorePorts) await this.#checkPorts(spec);
    this.#assertOpen();
    if (isCancelled()) throw processError('restart-cancelled', 'The restart was cancelled.', { component: spec.name });
    const keep = (spec.shutdownPolicy === 'inherit' ? this.#settings.get('processes').shutdownPolicy : spec.shutdownPolicy) === 'keep';
    const interactive = spec.startupMode === 'interactive';
    const execution = this.#create(spec, { mode: interactive ? 'pty' : keep ? 'supervised' : 'piped', environment, restart });
    this.#executions.set(execution.id, execution);
    this.#insert(execution);
    this.#transition(execution, 'starting');
    for (const warning of environment.warnings) execution.log.system(warning, 'warning');
    execution.log.system(`$ ${spec.command}`, 'debug');
    void this.#launch(execution)
      .catch((error) => this.#startFailed(execution, error))
      .finally(() => execution.spawned.resolve());
    return this.#describe(execution);
  }

  #create(spec, { mode, environment, restart = null, id = newId(), state = 'idle', startedAt = Date.now(), log = null }) {
    const milestone = () => {
      const deferred = Promise.withResolvers();
      return { promise: deferred.promise, settle: deferred.resolve };
    };
    const done = Promise.withResolvers();
    const execution = {
      id,
      spec,
      mode,
      supervised: mode === 'supervised',
      environment,
      restart,
      startedAt,
      stoppedAt: null,
      exitCode: null,
      signal: null,
      pid: null,
      parentPid: null,
      identity: null,
      child: null,
      known: [],
      error: null,
      readiness: 'pending',
      healthDetail: null,
      terminationReason: null,
      terminalSessionId: null,
      nextRestartAt: null,
      abort: new AbortController(),
      log: log ?? this.#logs.create(id, { persist: mode !== 'supervised' }),
      milestones: { started: milestone(), ready: milestone(), completed: milestone() },
      done: done.promise,
      finish: done.resolve,
      stopPromise: null,
      identifying: null,
      spawned: Promise.withResolvers(),
      isSpawning: false,
      isFailing: false,
      steps: new Set(),
      stepPid: null,
    };
    execution.redactor = new Redactor(environment?.sensitive ?? []);
    execution.machine = new StateMachine({ state });
    return execution;
  }

  async #launch(execution) {
    const { spec } = execution;
    for (const step of spec.preRunCommands) {
      const { code } = await this.#runStep(execution, step, 'Before start');
      if (execution.abort.signal.aborted) return;
      if (code !== 0) throw processError('pre-run-failed', `A command that runs before “${spec.name}” failed with code ${code ?? 'unknown'}.`, { component: spec.name, command: displayCommand(step.executable, step.arguments), recovery: ['Read the log for the reason, then start again.'] });
    }
    if (execution.abort.signal.aborted) return;
    const found = findExecutable(spec.executable, { cwd: spec.cwd, env: execution.environment.env });
    if (!found.path) throw spawnFailure(Object.assign(new Error(found.denied ?? spec.executable), { code: found.denied ? 'EACCES' : 'ENOENT' }), spec);
    const start = { piped: () => this.#spawnPiped(execution, found.path), pty: () => this.#spawnPty(execution, found.path), supervised: () => this.#spawnSupervised(execution, found.path) }[execution.mode];
    execution.isSpawning = true;
    await start();
    execution.spawned.resolve();
    if (execution.abort.signal.aborted || !isLive(execution.machine.state)) return;
    await this.#identify(execution);
    if (execution.machine.state === 'starting') await this.#awaitReadiness(execution);
  }

  #spawnPiped(execution, file) {
    const { spec, environment } = execution;
    return new Promise((resolve, reject) => {
      const child = spawn(file, spec.arguments, { cwd: spec.cwd, env: environment.env, detached: this.#platform.detached, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      execution.child = child;
      const assembler = new LineAssembler({ redactor: execution.redactor, emit: (lines) => execution.log.push(lines) });
      child.stdin.on('error', () => {});
      child.stdout.on('data', (chunk) => assembler.write('stdout', chunk));
      child.stderr.on('data', (chunk) => assembler.write('stderr', chunk));
      child.once('error', reject);
      child.once('spawn', () => {
        execution.pid = child.pid;
        resolve();
      });
      child.once('exit', (exitCode, signal) => {
        const closed = new Promise((settle) => child.once('close', settle));
        const limit = new Promise((settle) => setTimeout(settle, 300));
        void Promise.race([closed, limit]).then(() => {
          assembler.end();
          this.#exited(execution, { exitCode, signal });
        });
      });
    });
  }

  async #spawnPty(execution, file) {
    const { spec, environment } = execution;
    const session = this.#terminals.createManaged({ executionId: execution.id, project: spec.project, cwd: spec.cwd, executable: file, args: spec.arguments, env: environment.env, name: spec.name });
    const assembler = new LineAssembler({ redactor: execution.redactor, emit: (lines) => execution.log.push(lines) });
    execution.terminalSessionId = session.id;
    execution.pid = session.pid;
    session.onData((data) => assembler.write('stdout', data));
    session.onExit(({ exitCode, signal }) => {
      assembler.end();
      this.#exited(execution, { exitCode: signal ? null : exitCode, signal: signal || null });
    });
  }

  async #spawnSupervised(execution, file) {
    const { spec, environment } = execution;
    const status = await this.#supervisor.start(execution.id, { executable: file, arguments: spec.arguments, cwd: spec.cwd, env: environment.env, sensitive: environment.sensitive, logFile: this.#logs.fileOf(execution.id), maxBytes: this.#logs.maxBytes });
    execution.pid = status.pid;
    this.#watchSupervised(execution);
  }

  #watchSupervised(execution, { fromEnd = false } = {}) {
    execution.tail = new LogFileTail({ file: this.#logs.fileOf(execution.id), fromEnd, emit: (lines) => execution.log.push(lines, { persist: false }) });
    execution.unwatch = this.#supervisor.watch(execution.id, {
      isAlive: (pid) => this.#platform.alive(pid ?? execution.pid),
      onExit: async ({ exitCode, signal, known }) => {
        await execution.tail.stop();
        this.#exited(execution, { exitCode, signal, known });
      },
    });
  }

  #identify(execution) {
    execution.identifying ??= this.#readIdentity(execution).finally(() => {
      if (!execution.identity) execution.identifying = null;
    });
    return execution.identifying;
  }

  async #readIdentity(execution) {
    const identity = await this.#control.identity(execution.pid).catch(() => null);
    if (this.#closed || !isLive(execution.machine.state)) return;
    execution.identity = identity;
    execution.parentPid = identity?.ppid ?? null;
    this.#save(execution);
  }

  async #awaitReadiness(execution) {
    const { spec } = execution;
    execution.readiness = 'started';
    execution.milestones.started.settle({ ok: true, status: 'started' });
    this.#emit(execution, 'process.started', { severity: 'success', message: `${spec.name} started` });
    const checks = this.#readinessChecks(spec);
    if (!checks.length) {
      this.#transition(execution, 'running');
      this.#ready(execution, 'The process is running');
      return;
    }
    const context = this.#healthContext(execution);
    const outcomes = await Promise.all(checks.map((check) => waitUntilHealthy(check, context, { signal: execution.abort.signal, timeout: spec.startupTimeout || Infinity })));
    if (execution.abort.signal.aborted || execution.machine.state !== 'starting') return;
    const failed = outcomes.find((outcome) => outcome.status !== 'ready');
    this.#transition(execution, 'running');
    if (failed) this.#notReady(execution, failed);
    else this.#ready(execution, outcomes.map((outcome) => outcome.detail).join('. '));
    this.#monitorHealth(execution, checks, context);
  }

  #readinessChecks(spec) {
    if (spec.healthCheck) return [spec.healthCheck];
    return spec.expectedPorts.map((port) => ({ type: 'tcp', host: '127.0.0.1', port, initialDelay: 0, interval: 300, timeout: 1000, maxAttempts: Number.MAX_SAFE_INTEGER }));
  }

  #healthContext(execution) {
    return { cwd: execution.spec.cwd, env: execution.environment?.env, isAlive: () => isLive(execution.machine.state) && this.#platform.alive(execution.pid), containerHealth: this.#containerHealth };
  }

  #ready(execution, detail) {
    execution.readiness = 'ready';
    execution.healthDetail = detail;
    execution.milestones.ready.settle({ ok: true, status: 'ready', detail });
    this.#emit(execution, 'process.ready', { message: `${execution.spec.name} is ready` });
    void this.#postRun(execution);
  }

  #notReady(execution, outcome) {
    const timeout = outcome.status === 'timeout';
    execution.readiness = outcome.status;
    execution.healthDetail = outcome.detail;
    const message = timeout ? `${execution.spec.name} did not become ready in time` : `${execution.spec.name} failed its health check`;
    execution.log.system(`${message}. ${outcome.detail}. The process is still running.`, 'error');
    execution.milestones.ready.settle({ ok: false, status: outcome.status, detail: outcome.detail });
    this.#emit(execution, timeout ? 'process.startup-timeout' : 'process.unhealthy', { severity: 'error', message, payload: { detail: outcome.detail } });
  }

  #monitorHealth(execution, checks, context) {
    let failures = 0;
    const interval = Math.max(HEALTH_RECHECK_MS, ...checks.map((check) => check.interval));
    const recheck = async () => {
      if (execution.machine.state !== 'running') return;
      const outcomes = await Promise.all(checks.map((check) => evaluateHealth(check, context)));
      if (execution.abort.signal.aborted || execution.machine.state !== 'running') return;
      const failed = outcomes.find((outcome) => !outcome.healthy);
      failures = failed ? failures + 1 : 0;
      execution.healthDetail = (failed ?? outcomes[0]).detail;
      if (!failed && execution.readiness !== 'ready') this.#ready(execution, outcomes[0].detail);
      else if (failures === UNHEALTHY_AFTER && execution.readiness === 'ready') this.#notReady(execution, { status: 'unhealthy', detail: failed.detail });
      schedule();
    };
    const schedule = () => {
      execution.healthTimer = setTimeout(() => void recheck().catch(() => schedule()), interval);
      execution.healthTimer.unref?.();
    };
    schedule();
  }

  async #postRun(execution) {
    if (execution.postRunDone) return;
    execution.postRunDone = true;
    for (const step of execution.spec.postRunCommands) {
      const outcome = await this.#runStep(execution, step, 'After start').catch((error) => ({ code: null, error }));
      if (outcome.error) execution.log.system(outcome.error.message, 'error');
      if (outcome.code !== 0) return;
    }
  }

  #runStep(execution, step, label) {
    const running = this.#step(execution, step, label).finally(() => execution.steps.delete(running));
    execution.steps.add(running);
    return running;
  }

  async #step(execution, step, label) {
    if (execution.abort.signal.aborted) return { code: null };
    const { spec, environment } = execution;
    const command = execution.redactor.redact(displayCommand(step.executable, step.arguments));
    const found = findExecutable(step.executable, { cwd: spec.cwd, env: environment.env });
    if (!found.path) throw spawnFailure(Object.assign(new Error(step.executable), { code: found.denied ? 'EACCES' : 'ENOENT' }), { ...spec, executable: step.executable, command });
    execution.log.system(`${label}: $ ${command}`, 'debug');
    const child = spawn(found.path, step.arguments, { cwd: spec.cwd, env: environment.env, detached: this.#platform.detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const assembler = new LineAssembler({ redactor: execution.redactor, emit: (lines) => execution.log.push(lines) });
    child.stdout.on('data', (chunk) => assembler.write('stdout', chunk));
    child.stderr.on('data', (chunk) => assembler.write('stderr', chunk));
    execution.stepPid = child.pid ?? null;
    const cancelled = Promise.withResolvers();
    const stop = () => {
      if (!child.pid) return;
      void this.#control.stopTree(child.pid, { grace: 2000 }).catch(() => {}).then(() => cancelled.resolve(null));
    };
    execution.abort.signal.addEventListener('abort', stop, { once: true });
    try {
      const closed = new Promise((resolve, reject) => {
        child.once('error', (error) => reject(spawnFailure(error, { ...spec, executable: step.executable, command })));
        child.once('close', resolve);
      });
      const ended = await Promise.race([closed, cancelled.promise]);
      const code = execution.abort.signal.aborted && child.pid ? await cancelled.promise : ended;
      assembler.end();
      execution.log.system(`${label}: ended with code ${code ?? 'unknown'}`, code === 0 ? 'debug' : 'error');
      return { code };
    } finally {
      execution.stepPid = null;
      execution.abort.signal.removeEventListener('abort', stop);
    }
  }

  async #performStop(execution, options) {
    if (!execution.pid) await execution.spawned.promise;
    if (!execution.pid) {
      if (isLive(execution.machine.state)) this.#finish(execution, 'stopped');
      return this.#describe(execution);
    }
    const expected = this.#isOwnChild(execution) ? {} : { startedAt: execution.identity?.startedAt ?? null };
    const result = await this.#control.stopTree(execution.pid, { ...options, known: execution.known, ...expected });
    if (result.unverified) {
      const error = processError('identity-unverified', `“${execution.spec.name}” was not stopped: process ${execution.pid} could not be confirmed as the one Prism started.`, { component: execution.spec.name, recovery: [`Check process ${execution.pid} in the system’s process list, and end it there if it is yours.`] });
      execution.error = describeError(error);
      this.#changed(execution);
      throw error;
    }
    if (!result.stopped) {
      const error = processError('cleanup-failed', options.force ? `Some processes of “${execution.spec.name}” could not be stopped.` : `“${execution.spec.name}” did not stop within ${Math.round(options.grace / 1000)} seconds.`, {
        component: execution.spec.name,
        diagnostics: result.remaining.map((entry) => `${entry.pid} ${entry.command}`).join('\n'),
        recovery: ['Use Force terminate to end the remaining processes.'],
      });
      execution.error = describeError(error);
      this.#changed(execution);
      throw error;
    }
    execution.forced = result.forced;
    if (result.forced) execution.log.system('The process did not stop on its own and was ended by force.', 'warning');
    if (isLive(execution.machine.state)) {
      const settled = await Promise.race([execution.done.then(() => true), new Promise((resolve) => setTimeout(resolve, 2000, false))]);
      if (!settled && isLive(execution.machine.state)) this.#finish(execution, 'stopped');
    }
    return this.#describe(execution);
  }

  #exited(execution, { exitCode, signal, known = true }) {
    if (this.#closed || execution.isFailing || !isLive(execution.machine.state)) return;
    execution.exitCode = exitCode;
    execution.signal = signal;
    if (execution.machine.state === 'stopping') {
      this.#finish(execution, 'stopped');
      return;
    }
    if (!known) {
      execution.terminationReason = 'ended-unobserved';
      this.#finish(execution, 'unknown');
      return;
    }
    const clean = exitCode === 0;
    execution.terminationReason = clean ? 'completed' : signal ? 'signal' : 'error';
    if (!clean) {
      const message = signal ? `${execution.spec.name} was ended by ${signal}` : `${execution.spec.name} ended with code ${exitCode}`;
      execution.error = describeError(processError('unexpected-termination', `${message}.`, { component: execution.spec.name, command: execution.spec.command, diagnostics: execution.log.tail(40).filter((line) => line.severity === 'error' || line.stream === 'stderr').slice(-8).map((line) => line.text).join('\n') || null, recovery: ['Read the log for the reason, then restart.'] }));
    }
    this.#finish(execution, clean ? 'exited' : 'failed');
    void this.#reportLeftovers(execution);
    this.#scheduleRestart(execution);
  }

  async #startFailed(execution, error) {
    if (this.#closed || !isLive(execution.machine.state)) return;
    if (execution.machine.state === 'stopping') {
      if (!execution.pid) this.#finish(execution, 'stopped');
      return;
    }
    if (execution.pid) {
      execution.isFailing = true;
      await this.#control.stopTree(execution.pid, { grace: 2000 }).catch(() => {});
      if (execution.machine.state === 'stopping') {
        this.#finish(execution, 'stopped');
        return;
      }
    }
    const failure = spawnFailure(error, execution.spec);
    execution.error = describeError(failure);
    execution.terminationReason = failure.code;
    execution.log.system(failure.message, 'error');
    this.#finish(execution, 'failed');
  }

  #finish(execution, state) {
    clearTimeout(execution.healthTimer);
    execution.unwatch?.();
    execution.abort.abort();
    execution.stoppedAt = Date.now();
    execution.child = null;
    if (state !== 'stopped' && execution.readiness !== 'ready') execution.readiness = state === 'exited' ? execution.readiness : 'failed';
    this.#transition(execution, state);
    void execution.log.flush();
    const ok = state === 'exited';
    const outcome = { ok, status: state, detail: execution.error?.message ?? `Ended (${state})` };
    execution.milestones.started.settle(outcome);
    execution.milestones.ready.settle({ ...outcome, ok: false });
    execution.milestones.completed.settle(outcome);
    execution.finish(outcome);
    const [type, severity, message] = {
      exited: ['process.exited', 'info', `${execution.spec.name} finished`],
      stopped: ['process.stopped', 'info', `${execution.spec.name} stopped`],
      failed: ['process.failed', 'error', execution.error?.message ?? `${execution.spec.name} failed`],
      unknown: ['process.lost', 'warning', `${execution.spec.name} ended, and its exit code is not known`],
    }[state];
    this.#emit(execution, type, { severity, message });
    if (execution.terminalSessionId && state === 'stopped') this.#terminals.detach(execution.terminalSessionId);
    this.#trim();
  }

  async #reportLeftovers(execution) {
    if (!execution.pid || !this.#platform.detached) return;
    const left = await this.#platform.tree(execution.pid).catch(() => []);
    if (left.length) execution.log.system(`${left.length} child process${left.length === 1 ? ' is' : 'es are'} still running: ${left.map((entry) => `${entry.command} (${entry.pid})`).join(', ')}`, 'warning');
  }

  #scheduleRestart(execution) {
    const { mode, maxRestarts, delay } = execution.spec.restartPolicy;
    const failed = execution.machine.state === 'failed';
    if (this.#stopping || mode === 'never' || (mode === 'on-failure' && !failed)) return;
    const stable = execution.stoppedAt - execution.startedAt > STABLE_AFTER_MS;
    const count = (stable ? 0 : execution.restart?.count ?? 0) + 1;
    if (count > maxRestarts) {
      execution.log.system(`Not restarted again: it ended ${maxRestarts} times in a row.`, 'error');
      return;
    }
    const wait = Math.min(delay * 2 ** (count - 1), MAX_RESTART_DELAY);
    execution.nextRestartAt = Date.now() + wait;
    execution.log.system(`Restarting in ${Math.round(wait / 100) / 10} s (${count} of ${maxRestarts})`, 'warning');
    this.#changed(execution);
    const pending = { isCancelled: false, timer: null };
    pending.timer = setTimeout(() => {
      execution.nextRestartAt = null;
      void this.#again(execution, { of: execution.id, count }, false, () => pending.isCancelled).catch((error) => {
        if (pending.isCancelled) return;
        execution.error = describeError(error);
        execution.log.system(`The restart failed: ${error.message}`, 'error');
        this.#emit(execution, 'process.failed', { severity: 'error', message: `${execution.spec.name} could not be restarted: ${error.message}` });
      }).finally(() => {
        if (this.#restartTimers.get(execution.id) === pending) this.#restartTimers.delete(execution.id);
      });
    }, wait);
    this.#restartTimers.set(execution.id, pending);
  }

  #cancelRestart(id) {
    const pending = this.#restartTimers.get(id);
    if (!pending) return;
    pending.isCancelled = true;
    clearTimeout(pending.timer);
    this.#restartTimers.delete(id);
    const execution = this.#executions.get(id);
    if (execution) {
      execution.nextRestartAt = null;
      this.#changed(execution);
    }
  }

  cancelRestarts(filter = () => true) {
    for (const id of [...this.#restartTimers.keys()]) if (filter(this.#executions.get(id))) this.#cancelRestart(id);
  }

  cancelComponentRestarts(environmentId, componentId) {
    this.cancelRestarts(({ spec }) => spec.environmentId === environmentId && spec.componentId === componentId);
  }

  cancelRestart(id) {
    this.#cancelRestart(id);
    return this.getExecution(id);
  }

  async #layersOf(spec) {
    if (!spec.isRestored) return spec.layers.slice(1);
    if (!spec.environmentId && !spec.componentId) return [];
    const layers = spec.environmentId && (await this.#environmentLayers?.(spec.environmentId, spec.componentId));
    if (!layers) throw processError('cannot-restart', 'The environment that started this process no longer contains it, so its variables are not known.', { component: spec.name ?? null, recovery: ['Start the run configuration itself, or start it from its environment.'] });
    return layers;
  }

  async #again(previous, restart, ignorePorts, isCancelled) {
    const { spec } = previous;
    if (spec.configurationId) return this.startExecution({ configurationId: spec.configurationId, ignorePorts, layers: await this.#layersOf(spec), exitPolicy: spec.shutdownPolicy, environmentId: spec.environmentId, componentId: spec.componentId, restart, isCancelled });
    if (!spec.executable) throw processError('cannot-restart', 'This command was started before Prism was restarted, so it cannot be repeated from here.', { recovery: ['Start it again from its project.'] });
    this.#assertOpen();
    return this.#begin({ ...spec }, { ignorePorts, restart, isCancelled });
  }

  #adopt(row, metadata, pid, identity) {
    const supervised = metadata.mode === 'supervised';
    const spec = { ...metadata.spec, configurationId: row.run_configuration_id, name: row.name, command: row.command, layers: [], isRestored: true, environmentId: row.environment_id, componentId: row.component_id, project: metadata.project ?? null, restartPolicy: metadata.spec?.restartPolicy ?? { mode: 'never', maxRestarts: 1, delay: 1000 }, shutdownTimeout: metadata.spec?.shutdownTimeout ?? 10_000 };
    const execution = this.#create(spec, { id: row.id, mode: 'adopted', environment: null, state: 'unknown', startedAt: row.started_at, log: this.#logs.create(row.id, { persist: !supervised, restore: true }) });
    Object.assign(execution, { pid, identity, parentPid: row.parent_pid, supervised, readiness: 'started', postRunDone: true });
    this.#executions.set(execution.id, execution);
    this.#transition(execution, 'running');
    execution.milestones.started.settle({ ok: true, status: 'started' });
    execution.spawned.resolve();
    if (supervised) this.#watchSupervised(execution, { fromEnd: true });
    else {
      execution.log.system('Prism ended unexpectedly while this process was running. It can be stopped from here, but its new output cannot be shown.', 'warning');
      this.#watchOrphan(execution);
    }
    this.#emit(execution, 'process.reattached', { message: `${spec.name} is still running` });
    void this.#resumeHealth(execution);
    return this.#describe(execution);
  }

  async #resumeHealth(execution) {
    const checks = this.#adoptedChecks(execution.spec);
    if (!checks.length) {
      execution.readiness = 'ready';
      execution.milestones.ready.settle({ ok: true, status: 'ready', detail: 'Already running' });
      return;
    }
    try {
      if (checks.some((check) => check.type === 'command')) execution.environment = await this.#adoptedEnvironment(execution.spec);
    } catch (error) {
      if (!execution.abort.signal.aborted) this.#notReady(execution, { status: 'unhealthy', detail: `The health check could not be repeated: ${error.message}` });
      return;
    }
    const context = this.#healthContext(execution);
    const outcomes = await Promise.all(checks.map((check) => evaluateHealth(check, context)));
    if (execution.abort.signal.aborted || execution.machine.state !== 'running') return;
    const failed = outcomes.find((outcome) => !outcome.healthy);
    if (failed) this.#notReady(execution, { status: 'unhealthy', detail: failed.detail });
    else this.#ready(execution, outcomes.map((outcome) => outcome.detail).join('. '));
    this.#monitorHealth(execution, checks, context);
  }

  async #adoptedEnvironment(spec) {
    const current = await this.#configurations.executionSpec(spec.configurationId);
    return resolveEnvironment({ inherited: this.#env, file: current.environmentFilePath, cwd: current.cwd, layers: [current.variables, ...(await this.#layersOf(spec))] });
  }

  #adoptedChecks(spec) {
    let source = { healthCheck: null, expectedPorts: spec.expectedPorts ?? [] };
    if (spec.configurationId) {
      try {
        source = this.#configurations.getConfiguration(spec.configurationId);
      } catch {}
    }
    return this.#readinessChecks(source);
  }

  #watchOrphan(execution) {
    const timer = setInterval(() => {
      if (this.#platform.alive(execution.pid)) return;
      clearInterval(timer);
      this.#exited(execution, { exitCode: null, signal: null, known: false });
    }, 1000);
    timer.unref?.();
    execution.unwatch = () => clearInterval(timer);
  }

  #closeRecord(row, supervised) {
    let status = 'unknown';
    let reason = 'ended-unobserved';
    if (supervised?.endedAt) {
      status = supervised.exitCode === 0 ? 'exited' : 'failed';
      reason = supervised.exitCode === 0 ? 'completed' : 'error';
    }
    this.#db.update('executions', row.id, { status, stopped_at: supervised?.endedAt ?? Date.now(), exit_code: supervised?.exitCode ?? null, termination_reason: reason });
    return this.getExecution(row.id);
  }

  #checkDirectory(spec) {
    try {
      if (statSync(spec.cwd).isDirectory()) return;
    } catch {}
    throw processError('working-directory-missing', `The working directory does not exist: ${spec.cwd}`, { component: spec.name, recovery: ['Correct the working directory, or update the project’s location.'] });
  }

  async #checkPorts(spec) {
    try {
      await this.#ports.assertAvailable(spec.expectedPorts, spec.name);
    } catch (error) {
      if (error.code === 'port-occupied') this.#events.publish('port.conflict', { source: { kind: 'configuration', id: spec.configurationId ?? spec.name, name: spec.name }, severity: 'warning', message: `${spec.name}: ${error.message}`, payload: { configurationId: spec.configurationId, projectId: spec.project?.id ?? null, port: error.data.conflicts[0].port } });
      throw error;
    }
  }

  #portOwners() {
    const live = this.#live().filter((entry) => entry.pid);
    if (!live.length) return Promise.resolve(() => null);
    return this.#platform.processes().then((table) => {
      const owners = new Map(live.flatMap((execution) => descendants(table, execution.pid, { groups: this.#platform.detached }).map((entry) => [entry.pid, execution])));
      return ({ pid }) => {
        const execution = owners.get(pid);
        return execution ? { managed: true, executionId: execution.id, projectId: execution.spec.project?.id ?? null, configurationId: execution.spec.configurationId, owner: execution.spec.name } : null;
      };
    });
  }

  #transition(execution, state) {
    execution.machine.to(state);
    this.#save(execution);
    if (state === 'starting') this.#emit(execution, 'process.starting', { severity: 'debug', message: `${execution.spec.name} is starting` });
    else this.#changed(execution);
  }

  #emit(execution, type, { severity = 'info', message = null, payload = {} } = {}) {
    this.#events.publish(type, { source: { kind: 'execution', id: execution.id, name: execution.spec.name }, severity, message, payload: { executionId: execution.id, configurationId: execution.spec.configurationId, projectId: execution.spec.project?.id ?? null, environmentId: execution.spec.environmentId, componentId: execution.spec.componentId, terminationReason: execution.terminationReason, ...payload } });
  }

  #changed(execution) {
    this.#emit(execution, 'process.updated', { severity: 'debug' });
  }

  #insert(execution) {
    const { spec } = execution;
    this.#db.insert('executions', {
      id: execution.id,
      run_configuration_id: spec.configurationId,
      project_id: spec.project?.id ?? null,
      environment_id: spec.environmentId,
      component_id: spec.componentId,
      name: spec.name,
      command: spec.command,
      status: execution.machine.state,
      started_at: execution.startedAt,
      runtime_metadata: JSON.stringify(this.#metadata(execution)),
    });
  }

  #metadata(execution) {
    const { spec } = execution;
    return { mode: execution.mode === 'adopted' && execution.supervised ? 'supervised' : execution.mode, project: spec.project, restart: execution.restart, readiness: execution.readiness, forced: execution.forced ?? false, signal: execution.signal, error: execution.error, spec: { cwd: spec.cwd, shutdownPolicy: spec.shutdownPolicy, shutdownTimeout: spec.shutdownTimeout, restartPolicy: spec.restartPolicy, isService: spec.isService, expectedPorts: spec.expectedPorts ?? [] } };
  }

  #save(execution) {
    this.#db.update('executions', execution.id, {
      pid: execution.pid,
      parent_pid: execution.parentPid,
      process_identity: execution.identity ? JSON.stringify({ startedAt: execution.identity.startedAt, command: execution.identity.command }) : null,
      status: execution.machine.state,
      stopped_at: execution.stoppedAt,
      exit_code: execution.exitCode,
      termination_reason: execution.terminationReason,
      terminal_session_id: execution.terminalSessionId,
      runtime_metadata: JSON.stringify(this.#metadata(execution)),
    });
  }

  #describe(execution) {
    const { spec } = execution;
    return {
      id: execution.id,
      configurationId: spec.configurationId,
      projectId: spec.project?.id ?? null,
      projectName: spec.project?.name ?? null,
      environmentId: spec.environmentId ?? null,
      componentId: spec.componentId ?? null,
      name: spec.name,
      command: spec.command,
      workingDirectory: spec.cwd ?? null,
      pid: execution.pid,
      parentPid: execution.parentPid,
      state: execution.machine.state,
      readiness: execution.readiness,
      healthDetail: execution.healthDetail,
      startedAt: execution.startedAt,
      stoppedAt: execution.stoppedAt,
      exitCode: execution.exitCode,
      signal: execution.signal,
      terminationReason: execution.terminationReason,
      forced: execution.forced ?? false,
      terminalSessionId: execution.terminalSessionId,
      restartOf: execution.restart?.of ?? null,
      restartCount: execution.restart?.count ?? 0,
      nextRestartAt: execution.nextRestartAt,
      keepsRunning: execution.supervised,
      acceptsInput: execution.mode === 'piped' || execution.mode === 'pty',
      error: execution.error,
    };
  }

  #fromRow(row) {
    const metadata = json(row.runtime_metadata, {});
    return {
      id: row.id,
      configurationId: row.run_configuration_id,
      projectId: row.project_id,
      projectName: metadata.project?.name ?? null,
      environmentId: row.environment_id,
      componentId: row.component_id,
      name: row.name,
      command: row.command,
      workingDirectory: metadata.spec?.cwd ?? null,
      pid: row.pid,
      parentPid: row.parent_pid,
      state: row.status,
      readiness: metadata.readiness ?? 'pending',
      healthDetail: null,
      startedAt: row.started_at,
      stoppedAt: row.stopped_at,
      exitCode: row.exit_code,
      signal: metadata.signal ?? null,
      terminationReason: row.termination_reason,
      forced: metadata.forced ?? false,
      terminalSessionId: null,
      restartOf: metadata.restart?.of ?? null,
      restartCount: metadata.restart?.count ?? 0,
      nextRestartAt: null,
      keepsRunning: metadata.mode === 'supervised',
      acceptsInput: false,
      error: metadata.error ?? null,
    };
  }

  #isOwnChild(execution) {
    return execution.mode === 'piped' || execution.mode === 'pty';
  }

  #live() {
    return [...this.#executions.values()].filter((entry) => isLive(entry.machine.state));
  }

  #find(id) {
    const execution = this.#executions.get(id);
    if (execution) return execution;
    const row = this.#db.get('SELECT * FROM executions WHERE id = ?', [id]);
    if (!row) throw processError('execution-not-found', 'That execution is no longer recorded.');
    const metadata = json(row.runtime_metadata, {});
    return { id, spec: { configurationId: row.run_configuration_id, name: row.name, layers: [], isRestored: true, shutdownPolicy: metadata.spec?.shutdownPolicy ?? 'inherit', environmentId: row.environment_id, componentId: row.component_id }, machine: { state: row.status }, done: Promise.resolve() };
  }

  #active(id) {
    const execution = this.#executions.get(id);
    if (!execution || !isLive(execution.machine.state)) throw processError('not-running', 'That process is not running.', { component: execution?.spec.name ?? null });
    return execution;
  }

  #assertOpen() {
    if (this.#stopping) throw processError('application-closing', 'Prism is closing.');
  }

  #trim() {
    const ended = [...this.#executions.values()].filter((entry) => !isLive(entry.machine.state) && !this.#restartTimers.has(entry.id));
    for (const execution of ended.slice(0, Math.max(0, ended.length - KEPT_IN_MEMORY))) this.#executions.delete(execution.id);
  }

  #prune() {
    const { retainedExecutions, retentionDays } = this.#settings.get('logs');
    const oldest = Date.now() - retentionDays * 86_400_000;
    const live = new Set(this.#live().map((entry) => entry.id));
    const rows = this.#db.all('SELECT id, started_at FROM executions ORDER BY started_at DESC');
    const stale = rows.filter((row, index) => !live.has(row.id) && (index >= retainedExecutions || row.started_at < oldest));
    for (const row of stale) this.#forget(row.id);
    this.#logs.prune(new Set(this.#db.all('SELECT id FROM executions').map((row) => row.id)), live);
  }

  #forget(id) {
    this.#executions.delete(id);
    this.#db.run('DELETE FROM executions WHERE id = ?', [id]);
    this.#logs.remove(id);
    this.#supervisor.remove(id);
  }

  prune() {
    this.#prune();
  }
}
