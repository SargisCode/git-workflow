import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { GitError, GitNotFoundError } from '../utils/errors.js';
import { childFinished, childStarted } from '../utils/signals.js';

const STDERR_TAIL_LIMIT = 64 * 1024;

export const ACTIVE_MARKER = 'GIT_WORKFLOW_ACTIVE';

export function findAllOnPath(name, env = process.env) {
  const found = [];
  for (const directory of (env.PATH ?? '').split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile() && !found.includes(candidate)) found.push(candidate);
    } catch {}
  }
  return found;
}

export function resolveGitBinary(env = process.env) {
  return env.GIT_WORKFLOW_GIT_BINARY || findAllOnPath('git', env)[0] || null;
}

const exitCodeFromSignal = (signal) => {
  const number = signal ? osConstants.signals[signal] : undefined;
  return number ? 128 + number : 1;
};

const toSpawnError = (binary, error) => (error?.code === 'ENOENT' ? new GitNotFoundError(binary) : error);

export class GitClient {
  #cwd;
  #env;
  #binary;
  #terminal;

  constructor({ cwd = process.cwd(), env = process.env, binary, terminal = {} } = {}) {
    this.#cwd = cwd;
    this.#env = env;
    this.#binary = binary || resolveGitBinary(env) || 'git';
    this.#terminal = terminal;
  }

  get cwd() {
    return this.#cwd;
  }

  get env() {
    return this.#env;
  }

  get binary() {
    return this.#binary;
  }

  at(directory) {
    return new GitClient({ cwd: directory, env: this.#env, binary: this.#binary, terminal: this.#terminal });
  }

  withEnv(extra) {
    return new GitClient({
      cwd: this.#cwd,
      env: { ...this.#env, ...extra },
      binary: this.#binary,
      terminal: this.#terminal,
    });
  }

  run(args, { input, encoding = 'utf8' } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.#binary, args, {
          cwd: this.#cwd,
          env: {
            ...this.#env,
            [ACTIVE_MARKER]: '1',
            GIT_TERMINAL_PROMPT: '0',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_PAGER: 'cat',
            PAGER: 'cat',
          },
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        reject(toSpawnError(this.#binary, error));
        return;
      }
      const out = [];
      const err = [];
      child.stdout.on('data', (chunk) => out.push(chunk));
      child.stderr.on('data', (chunk) => err.push(chunk));
      child.on('error', (error) => reject(toSpawnError(this.#binary, error)));
      child.on('close', (code, signal) => {
        const stdout = Buffer.concat(out);
        resolve({
          code: code ?? exitCodeFromSignal(signal),
          signal,
          stdout: encoding === 'buffer' ? stdout : stdout.toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        });
      });
      if (input !== undefined) {
        child.stdin.on('error', () => {});
        child.stdin.end(input);
      }
    });
  }

  async output(args, options = {}) {
    const result = await this.run(args, options);
    if (result.code !== 0) {
      const detail = result.stderr.trim().split('\n').filter(Boolean).pop() || `exit code ${result.code}`;
      throw new GitError(`git ${args[0]} failed: ${detail}`, { args, code: result.code, stderr: result.stderr });
    }
    if (options.encoding === 'buffer') return result.stdout;
    return options.trim === false ? result.stdout : result.stdout.trim();
  }

  async check(args, options) {
    const result = await this.run(args, options);
    if (result.code !== 0) {
      throw new GitError(`git ${args.join(' ')} failed: ${result.stderr.trim()}`, {
        args,
        code: result.code,
        stderr: result.stderr,
      });
    }
    return result;
  }

  interactive(args) {
    const stdin = this.#terminal.stdin ?? 'inherit';
    const stdout = this.#terminal.stdout ?? process.stdout;
    const stderr = this.#terminal.stderr ?? process.stderr;
    return new Promise((resolve, reject) => {
      const pipeStdout = stdout !== process.stdout;
      let child;
      try {
        child = spawn(this.#binary, args, {
          cwd: this.#cwd,
          env: { ...this.#env, [ACTIVE_MARKER]: '1' },
          stdio: [stdin, pipeStdout ? 'pipe' : 'inherit', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        reject(toSpawnError(this.#binary, error));
        return;
      }
      childStarted();
      let tail = '';
      if (pipeStdout) child.stdout.on('data', (chunk) => stdout.write(chunk));
      child.stderr.on('data', (chunk) => {
        stderr.write(chunk);
        tail = (tail + chunk.toString('utf8')).slice(-STDERR_TAIL_LIMIT);
      });
      const forwardTerm = () => child.kill('SIGTERM');
      process.on('SIGTERM', forwardTerm);
      let settled = false;
      const finish = (callback) => {
        if (settled) return;
        settled = true;
        process.off('SIGTERM', forwardTerm);
        childFinished();
        callback();
      };
      child.on('error', (error) => finish(() => reject(toSpawnError(this.#binary, error))));
      child.on('close', (code, signal) =>
        finish(() => resolve({ code: code ?? exitCodeFromSignal(signal), signal, stderr: tail })),
      );
    });
  }
}
