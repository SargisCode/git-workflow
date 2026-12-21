import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { json } from '../core/database.js';
import { terminalError } from '../core/errors.js';
import { findExecutable } from '../core/executables.js';
import { newId } from '../core/ids.js';
import { baseEnvironment } from '../run/environment.js';

const BATCH_MS = 12;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 128 * 1024;
const MIN_BUFFER = 256 * 1024;
const BYTES_PER_LINE = 120;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh', 'login']);

export class TerminalService {
  #db;
  #events;
  #settings;
  #platform;
  #control;
  #pty;
  #env;
  #sessions = new Map();
  #closed = false;
  #listeners = new Set();

  constructor({ db, events, settings, platform, control, pty, env }) {
    this.#db = db;
    this.#events = events;
    this.#settings = settings;
    this.#platform = platform;
    this.#control = control;
    this.#pty = pty;
    this.#env = env;
    this.#db.run("UPDATE terminal_sessions SET status = 'lost' WHERE status = 'active'");
  }

  get available() {
    return Boolean(this.#pty);
  }

  onOutput(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  shells() {
    return { shells: this.#platform.shells(), default: this.#platform.defaultShell(), available: this.available };
  }

  createSession({ project = null, cwd = null, shell = null, args = null, variables = {}, name = null, cols = 80, rows = 24, kind = 'shell', metadata = {} } = {}) {
    const settings = this.#settings.get('terminal');
    const program = shell || settings.shell || this.#platform.defaultShell();
    const directory = cwd || project?.path || settings.workingDirectory || os.homedir();
    const usesDefaultShell = kind === 'shell' && !args;
    return this.#open({
      project,
      directory,
      executable: program,
      args: usesDefaultShell ? (settings.shellArguments ?? this.#platform.shellArguments(program)) : (args ?? []),
      env: { ...baseEnvironment(this.#env), ...variables },
      name: name ?? (project ? project.name : path.basename(program)),
      cols,
      rows,
      kind,
      metadata,
    });
  }

  createManaged({ executionId, project = null, cwd, executable, args, env, name, cols = 100, rows = 30 }) {
    return this.#open({ project, directory: cwd, executable, args, env, name, cols, rows, kind: 'execution', executionId, metadata: {} });
  }

  writeInput(id, data) {
    const session = this.#active(id);
    session.pty.write(data);
    session.lastActivityAt = Date.now();
  }

  resizeSession(id, cols, rows) {
    const session = this.#session(id);
    session.cols = cols;
    session.rows = rows;
    if (session.status !== 'active') return;
    try {
      session.pty.resize(cols, rows);
    } catch {}
  }

  renameSession(id, name) {
    const session = this.#session(id);
    session.name = name;
    this.#db.run('UPDATE terminal_sessions SET name = ? WHERE id = ?', [name, id]);
    this.#changed(session);
    return this.#describe(session);
  }

  attach(id) {
    const session = this.#session(id);
    this.#flush(session);
    session.attached = true;
    session.unacknowledged = 0;
    this.#resume(session);
    return { session: this.#describe(session), data: session.buffer, offset: session.offset };
  }

  detach(id) {
    const session = this.#sessions.get(id);
    if (!session) return;
    session.attached = false;
    session.unacknowledged = 0;
    this.#resume(session);
  }

  detachAll() {
    for (const id of this.#sessions.keys()) this.detach(id);
  }

  acknowledge(id, count) {
    const session = this.#sessions.get(id);
    if (!session) return;
    session.unacknowledged = Math.max(0, session.unacknowledged - count);
    if (session.unacknowledged < LOW_WATER) this.#resume(session);
  }

  async closeSession(id) {
    const session = this.#session(id);
    if (session.executionId && session.status === 'active') {
      this.detach(id);
      return { closed: false, detached: true, executionId: session.executionId };
    }
    if (session.status === 'active') await this.#kill(session);
    this.#sessions.delete(id);
    this.#db.run("UPDATE terminal_sessions SET status = 'closed', last_activity_at = ? WHERE id = ?", [Date.now(), id]);
    this.#events.publish('terminal.closed', { source: { kind: 'terminal', id, name: session.name }, severity: 'debug', payload: { sessionId: id } });
    return { closed: true, detached: false, executionId: null };
  }

  getSessionStatus(id) {
    return this.#describe(this.#session(id));
  }

  listSessions() {
    return [...this.#sessions.values()].map((session) => this.#describe(session));
  }

  transcript(id) {
    return this.#session(id).buffer;
  }

  previousSessions() {
    return this.#db.all("SELECT * FROM terminal_sessions WHERE status = 'lost' ORDER BY created_at").map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      shell: row.shell,
      workingDirectory: row.working_directory,
      kind: json(row.session_metadata, {}).kind ?? 'shell',
      createdAt: row.created_at,
      lastActivityAt: row.last_activity_at,
    }));
  }

  forgetPrevious() {
    this.#db.run("DELETE FROM terminal_sessions WHERE status IN ('lost', 'closed', 'exited')");
    return true;
  }

  async shutdown({ except = () => false } = {}) {
    await Promise.all([...this.#sessions.values()].filter((session) => session.status === 'active' && !except(session)).map((session) => this.#kill(session, 1500)));
    this.#closed = true;
    this.#listeners.clear();
  }

  shutdownNow() {
    this.#closed = true;
    this.#listeners.clear();
    for (const session of this.#sessions.values()) {
      if (session.status !== 'active') continue;
      try {
        session.pty.kill();
      } catch {}
    }
  }

  #open({ project, directory, executable, args, env, name, cols, rows, kind, executionId = null, metadata }) {
    if (!this.#pty) throw terminalError('pty-unavailable', 'Terminals are not available in this installation.', { hint: 'The terminal component could not be loaded. Everything else keeps working.', recoverable: false });
    try {
      if (!statSync(directory).isDirectory()) throw new Error();
    } catch {
      throw terminalError('working-directory-missing', `The terminal’s folder does not exist: ${directory}`, { recovery: ['Choose another working directory.'] });
    }
    const found = findExecutable(executable, { cwd: directory, env });
    if (!found.path) throw terminalError('shell-unavailable', found.denied ? `${found.denied} is not executable.` : `${executable} was not found.`, { recovery: ['Choose another shell in Settings → Terminal.'] });
    let pty;
    try {
      pty = this.#pty.spawn(found.path, args, { name: 'xterm-256color', cols, rows, cwd: directory, env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'git-workflow' } });
    } catch (error) {
      throw terminalError('pty-failed', 'The terminal could not be started.', { diagnostics: error.message, recovery: ['Close terminals you no longer need and try again.'] });
    }
    const now = Date.now();
    const limit = Math.max(MIN_BUFFER, this.#settings.get('terminal').scrollback * BYTES_PER_LINE);
    const session = { id: newId(), projectId: project?.id ?? null, executionId, name, shell: found.path, args, workingDirectory: directory, status: 'active', kind, metadata, createdAt: now, lastActivityAt: now, exitCode: null, signal: null, cols, rows, pty, pid: pty.pid, buffer: '', limit, offset: 0, pending: '', timer: null, attached: false, unacknowledged: 0, paused: false, waiters: new Set() };
    this.#sessions.set(session.id, session);
    this.#db.insert('terminal_sessions', {
      id: session.id,
      project_id: session.projectId,
      execution_id: executionId,
      name,
      shell: found.path,
      working_directory: directory,
      status: executionId ? 'managed' : 'active',
      created_at: now,
      last_activity_at: now,
      session_metadata: JSON.stringify({ kind, ...metadata }),
    });
    pty.onData((data) => this.#receive(session, data));
    pty.onExit(({ exitCode, signal }) => this.#exited(session, exitCode, signal));
    this.#events.publish('terminal.opened', { source: { kind: 'terminal', id: session.id, name }, severity: 'debug', payload: { sessionId: session.id, executionId } });
    return executionId ? { ...this.#describe(session), onData: (listener) => pty.onData(listener), onExit: (listener) => pty.onExit(listener) } : this.#describe(session);
  }

  #receive(session, data) {
    session.lastActivityAt = Date.now();
    session.pending += data;
    session.offset += data.length;
    session.buffer += data;
    if (session.buffer.length > session.limit * 1.25) {
      const cut = session.buffer.length - session.limit;
      const line = session.buffer.indexOf('\n', cut);
      session.buffer = session.buffer.slice(line === -1 ? cut : line + 1);
    }
    session.timer ??= setTimeout(() => this.#flush(session), BATCH_MS);
  }

  #flush(session) {
    clearTimeout(session.timer);
    session.timer = null;
    const data = session.pending;
    session.pending = '';
    if (!data || !session.attached) return;
    session.unacknowledged += data.length;
    if (session.unacknowledged > HIGH_WATER && !session.paused && session.status === 'active') {
      session.paused = true;
      session.pty.pause();
    }
    for (const listener of this.#listeners) listener({ id: session.id, data, offset: session.offset });
  }

  #resume(session) {
    if (!session.paused) return;
    session.paused = false;
    if (session.status === 'active') session.pty.resume();
  }

  #exited(session, exitCode, signal) {
    if (this.#closed) return;
    if (session.status !== 'active') return;
    this.#flush(session);
    session.status = 'exited';
    session.exitCode = exitCode;
    session.signal = signal || null;
    for (const waiter of session.waiters) waiter();
    if (!this.#sessions.has(session.id)) return;
    this.#db.run("UPDATE terminal_sessions SET status = 'exited', last_activity_at = ? WHERE id = ?", [Date.now(), session.id]);
    this.#changed(session);
  }

  async #kill(session, grace = 3000) {
    const gone = new Promise((resolve) => session.waiters.add(resolve));
    this.#resume(session);
    const known = await this.#platform.tree(session.pid);
    if (this.#platform.detached) {
      try {
        session.pty.kill('SIGHUP');
      } catch {}
    }
    const result = await this.#control.stopTree(session.pid, { grace, known });
    if (!this.#platform.detached) session.pty.kill();
    await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 1000))]);
    if (!result.stopped) throw terminalError('terminal-cleanup-failed', 'Some programs of this terminal are still running.', { diagnostics: result.remaining.map((entry) => `${entry.pid} ${entry.command}`).join('\n') });
  }

  #foreground(session) {
    if (session.status !== 'active' || !this.#platform.detached) return null;
    try {
      return path.basename(session.pty.process ?? '').replace(/^-/, '') || null;
    } catch {
      return null;
    }
  }

  #describe(session) {
    const foreground = this.#foreground(session);
    return {
      id: session.id,
      projectId: session.projectId,
      executionId: session.executionId,
      name: session.name,
      shell: session.shell,
      workingDirectory: session.workingDirectory,
      status: session.status,
      kind: session.kind,
      pid: session.pid,
      exitCode: session.exitCode,
      signal: session.signal,
      foreground,
      busy: Boolean(foreground && !SHELLS.has(foreground) && foreground !== path.basename(session.shell)),
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      cols: session.cols,
      rows: session.rows,
      metadata: session.metadata,
    };
  }

  #changed(session) {
    this.#events.publish('terminal.updated', { source: { kind: 'terminal', id: session.id, name: session.name }, severity: 'debug', payload: { sessionId: session.id } });
  }

  #session(id) {
    const session = this.#sessions.get(id);
    if (!session) throw terminalError('session-not-found', 'That terminal is closed.');
    return session;
  }

  #active(id) {
    const session = this.#session(id);
    if (session.status !== 'active') throw terminalError('session-disconnected', 'The program in this terminal has ended.', { recovery: ['Open a new terminal.'] });
    return session;
  }
}
