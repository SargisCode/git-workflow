import { spawn } from 'node:child_process';
import { displayCommand } from './command-line.js';
import { WorkspaceError, describeError } from './errors.js';
import { newId } from './ids.js';
import { Redactor } from './redact.js';
import { LineAssembler } from '../run/log-lines.js';
import { LogBuffer } from '../run/log-store.js';

const KEPT = 40;
const BUFFER = 3000;

export class JobService {
  #events;
  #control;
  #platform;
  #jobs = new Map();

  constructor({ events, control, platform }) {
    this.#events = events;
    this.#control = control;
    this.#platform = platform;
  }

  start({ label, kind, category = 'docker', target = null, steps, onFailure = null, onSuccess = null }) {
    const job = { id: newId(), label, kind, category, target, state: 'running', startedAt: Date.now(), endedAt: null, exitCode: null, error: null, log: new LogBuffer({ limit: BUFFER }), cancelled: false, child: null };
    this.#jobs.set(job.id, job);
    this.#publish(job);
    job.done = this.#run(job, { steps, onFailure, onSuccess });
    this.#trim();
    return this.#describe(job);
  }

  async wait(id, { signal = null } = {}) {
    const job = this.#find(id);
    const cancel = () => void this.cancel(id).catch(() => {});
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await job.done;
      return this.#describe(job);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async cancel(id) {
    const job = this.#find(id);
    if (job.state !== 'running') return this.#describe(job);
    job.cancelled = true;
    if (job.child?.pid) await this.#control.stopTree(job.child.pid, { grace: 5000 });
    await job.done;
    return this.#describe(job);
  }

  get(id) {
    return this.#describe(this.#find(id));
  }

  list() {
    return [...this.#jobs.values()].map((job) => this.#describe(job)).reverse();
  }

  logs(id, limit) {
    return this.#find(id).log.tail(limit);
  }

  follow(id, listener) {
    return this.#find(id).log.subscribe(listener);
  }

  shutdownNow() {
    for (const job of this.#jobs.values()) {
      if (job.state !== 'running') continue;
      job.cancelled = true;
      const pid = job.child?.pid;
      if (pid) this.#platform.signal([{ pid, pgid: pid }], { rootPid: pid });
    }
  }

  async shutdown() {
    await Promise.allSettled([...this.#jobs.values()].filter((job) => job.state === 'running').map((job) => this.cancel(job.id)));
  }

  async #run(job, { steps, onFailure, onSuccess }) {
    try {
      for (const step of steps) {
        if (job.cancelled) break;
        job.exitCode = await this.#step(job, step);
        if (job.exitCode !== 0) break;
      }
      if (job.cancelled) job.state = 'cancelled';
      else if (job.exitCode === 0) {
        job.state = 'succeeded';
        await onSuccess?.();
      } else {
        job.state = 'failed';
        const output = job.log.tail(60).filter((line) => line.stream !== 'system').map((line) => line.text).join('\n');
        const error = onFailure?.(output, job.exitCode) ?? new WorkspaceError('job-failed', `${job.label} failed with code ${job.exitCode}.`, { category: job.category, diagnostics: output.split('\n').slice(-8).join('\n') });
        job.error = describeError(error);
      }
    } catch (error) {
      job.state = job.cancelled ? 'cancelled' : 'failed';
      job.error = describeError(error);
      job.log.system(error.message, 'error');
    }
    job.endedAt = Date.now();
    job.child = null;
    this.#publish(job);
  }

  #step(job, { executable, args, cwd, env, sensitive = [] }) {
    const redactor = new Redactor(sensitive);
    job.log.system(`$ ${redactor.redact(displayCommand(executable, args))}`, 'debug');
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { cwd, env, detached: this.#platform.detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const assembler = new LineAssembler({ redactor, emit: (lines) => job.log.push(lines) });
      job.child = child;
      child.stdout.on('data', (chunk) => assembler.write('stdout', chunk));
      child.stderr.on('data', (chunk) => assembler.write('stderr', chunk));
      child.once('error', reject);
      child.once('close', (code) => {
        assembler.end();
        resolve(code ?? 1);
      });
    });
  }

  #describe({ log, done, child, cancelled, ...job }) {
    return { ...job };
  }

  #publish(job) {
    const ended = job.state !== 'running';
    this.#events.publish(ended ? 'job.finished' : 'job.started', { source: { kind: 'job', id: job.id, name: job.label }, severity: job.state === 'failed' ? 'error' : 'debug', message: ended ? `${job.label}: ${job.state}` : `${job.label} started`, payload: { job: this.#describe(job) } });
  }

  #find(id) {
    const job = this.#jobs.get(id);
    if (!job) throw new WorkspaceError('job-not-found', 'That task is no longer recorded.');
    return job;
  }

  #trim() {
    for (const job of [...this.#jobs.values()].slice(0, Math.max(0, this.#jobs.size - KEPT))) if (job.state !== 'running') this.#jobs.delete(job.id);
  }
}
