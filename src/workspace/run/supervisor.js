import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { processError } from '../core/errors.js';

const SCRIPT = fileURLToPath(new URL('./supervisor-main.js', import.meta.url));
const START_TIMEOUT = 15_000;
const POLL_MS = 250;

export class Supervisor {
  #dir;
  #execPath;

  constructor({ dir, execPath = process.execPath }) {
    this.#dir = dir;
    this.#execPath = execPath;
  }

  statusFile(id) {
    return path.join(this.#dir, `${id}.json`);
  }

  status(id) {
    try {
      return JSON.parse(readFileSync(this.statusFile(id), 'utf8'));
    } catch {
      return null;
    }
  }

  remove(id) {
    rmSync(this.statusFile(id), { force: true });
  }

  async start(id, { executable, arguments: args, cwd, env, sensitive, logFile, maxBytes }) {
    const helper = spawn(this.#execPath, [SCRIPT], { cwd: path.parse(this.#dir).root, env: { PATH: env.PATH ?? '', ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' }, detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    let failure = null;
    helper.once('error', (error) => {
      failure = error.message;
    });
    helper.once('exit', (code) => {
      failure ??= `The supervisor ended with code ${code}.`;
    });
    helper.stdin.on('error', () => {});
    helper.stdin.end(JSON.stringify({ executable, arguments: args, cwd, env, sensitive, logFile, maxBytes, statusFile: this.statusFile(id) }));
    helper.unref();
    const deadline = Date.now() + START_TIMEOUT;
    while (Date.now() < deadline) {
      const status = this.status(id);
      if (status?.error) throw Object.assign(new Error(status.error), { code: status.error });
      if (status?.pid) return status;
      if (failure) break;
      await delay(30);
    }
    throw processError('supervisor-failed', 'The background supervisor did not start.', { diagnostics: failure, recovery: ['Use the policy “Stop when Prism quits” for this configuration.'] });
  }

  watch(id, { isAlive, onExit }) {
    let misses = 0;
    const timer = setInterval(() => {
      const status = this.status(id);
      if (status?.endedAt) {
        clearInterval(timer);
        onExit({ exitCode: status.exitCode, signal: status.signal, known: true });
      } else if (!isAlive(status?.pid)) {
        misses += 1;
        if (misses < 12) return;
        clearInterval(timer);
        onExit({ exitCode: null, signal: null, known: false });
      } else {
        misses = 0;
      }
    }, POLL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}
