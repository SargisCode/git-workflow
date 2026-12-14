import { EventEmitter } from 'node:events';
import { OperationCancelledError, OperationTimeoutError, UsageError } from '../utils/errors.js';
import { classifyError } from './classify.js';
import { withOperation } from './context.js';

const OUTPUT_LIMIT = 64 * 1024;
const COMMAND_LIMIT = 100;
const HISTORY_LIMIT = 200;

export const OperationStatus = Object.freeze({
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TIMED_OUT: 'timed-out',
});

const tail = (text) => (text.length > OUTPUT_LIMIT ? text.slice(-OUTPUT_LIMIT) : text);

export class Operation {
  id;
  type;
  kind;
  label;
  repository;
  startedAt;
  finishedAt = null;
  status = OperationStatus.RUNNING;
  exitCode = null;
  stdout = '';
  stderr = '';
  commands = [];
  progress = null;
  error = null;
  cancellable;

  #controller = new AbortController();
  #onChange;

  constructor({ id, type, kind = 'write', label = null, repository = null, cancellable = true, now = Date.now, onChange = () => {} }) {
    Object.assign(this, { id, type, kind, label: label ?? type, repository, cancellable });
    this.startedAt = now();
    this.#onChange = onChange;
  }

  get signal() {
    return this.#controller.signal;
  }

  get cancelled() {
    return this.status === OperationStatus.CANCELLED || (this.#controller.signal.aborted && this.#controller.signal.reason instanceof OperationCancelledError);
  }

  get finished() {
    return this.status !== OperationStatus.RUNNING;
  }

  record(entry) {
    this.commands.push({
      program: entry.program ?? 'git',
      shell: entry.shell === true,
      args: entry.args,
      startedAt: entry.startedAt,
      finishedAt: entry.finishedAt,
      code: entry.code,
      stopped: entry.stopped ?? null,
    });
    if (this.commands.length > COMMAND_LIMIT) this.commands.shift();
    if (entry.stdout) this.stdout = tail(this.stdout + entry.stdout);
    if (entry.stderr) this.stderr = tail(this.stderr + entry.stderr);
    if (entry.code !== 0 || this.exitCode === null) this.exitCode = entry.code;
    this.#onChange(this);
  }

  reportProgress({ phase, percent }) {
    if (this.finished) return;
    this.progress = { phase, percent };
    this.#onChange(this);
  }

  cancel() {
    if (this.finished) return false;
    if (!this.cancellable) throw new UsageError(`"${this.label}" cannot be cancelled once it has started.`);
    this.#controller.abort(new OperationCancelledError(`Cancelled "${this.label}".`, { hint: 'Git was stopped part-way; check the repository state before trying again.' }));
    return true;
  }

  timeOut(ms) {
    if (!this.finished) this.#controller.abort(new OperationTimeoutError(Math.round(ms / 1000)));
  }

  settle(status, { error = null, now = Date.now } = {}) {
    this.status = status;
    this.finishedAt = now();
    this.progress = null;
    if (error) {
      const { category, retryable } = classifyError(error);
      this.error = { message: error.message, hint: error.hint ?? null, category, retryable };
    }
    if (this.exitCode === null) this.exitCode = status === OperationStatus.SUCCEEDED ? 0 : null;
    this.#onChange(this);
  }

  toJSON() {
    return {
      id: this.id,
      type: this.type,
      kind: this.kind,
      label: this.label,
      repository: this.repository,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      durationMs: this.finishedAt === null ? null : this.finishedAt - this.startedAt,
      status: this.status,
      exitCode: this.exitCode,
      stdout: this.stdout,
      stderr: this.stderr,
      commands: this.commands.map((command) => ({ ...command, args: [...command.args] })),
      progress: this.progress,
      error: this.error,
      cancellable: this.cancellable,
      cancelled: this.cancelled,
    };
  }
}

export class OperationManager extends EventEmitter {
  #active = new Map();
  #history = [];
  #limit;
  #now;
  #sequence = 0;

  constructor({ historyLimit = HISTORY_LIMIT, now = Date.now } = {}) {
    super();
    this.#limit = historyLimit;
    this.#now = now;
  }

  async run({ type, kind = 'write', label, repository = null, timeout = null, cancellable = true, keep = kind !== 'read' }, task) {
    if (typeof type !== 'string' || !type) throw new UsageError('An operation needs a type.');
    this.#sequence += 1;
    const operation = new Operation({
      id: `op-${this.#now().toString(36)}-${this.#sequence}`,
      type,
      kind,
      label,
      repository,
      cancellable,
      now: this.#now,
      onChange: (changed) => this.emit('change', changed),
    });
    this.#active.set(operation.id, operation);
    this.emit('start', operation);
    const timer = Number.isFinite(timeout) && timeout > 0 ? setTimeout(() => operation.timeOut(timeout), timeout) : null;
    timer?.unref?.();
    try {
      const value = await withOperation(operation, () => task(operation));
      operation.settle(OperationStatus.SUCCEEDED, { now: this.#now });
      return value;
    } catch (error) {
      const status = error instanceof OperationCancelledError ? OperationStatus.CANCELLED : error instanceof OperationTimeoutError ? OperationStatus.TIMED_OUT : OperationStatus.FAILED;
      operation.settle(status, { error, now: this.#now });
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      this.#active.delete(operation.id);
      if (keep || operation.status !== OperationStatus.SUCCEEDED) this.#remember(operation);
      this.emit('finish', operation);
    }
  }

  cancel(id) {
    const operation = this.#active.get(id);
    if (!operation) throw new UsageError('That operation is no longer running.');
    return operation.cancel();
  }

  cancelAll(repository = null) {
    let count = 0;
    for (const operation of this.#active.values()) {
      if (repository !== null && operation.repository !== repository) continue;
      if (operation.cancellable && operation.cancel()) count += 1;
    }
    return count;
  }

  get(id) {
    const operation = this.#active.get(id) ?? this.#history.find((entry) => entry.id === id);
    return operation ? operation.toJSON() : null;
  }

  active({ repository = null } = {}) {
    return [...this.#active.values()].filter((operation) => repository === null || operation.repository === repository).map((operation) => operation.toJSON());
  }

  history({ repository = null, limit = this.#limit } = {}) {
    return this.#history
      .filter((operation) => repository === null || operation.repository === repository)
      .slice(-Math.max(1, Number(limit) || this.#limit))
      .reverse()
      .map((operation) => operation.toJSON());
  }

  clearHistory() {
    this.#history = [];
  }

  #remember(operation) {
    this.#history.push(operation);
    if (this.#history.length > this.#limit) this.#history.splice(0, this.#history.length - this.#limit);
  }
}
