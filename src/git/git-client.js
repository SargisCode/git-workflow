import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { GitError, GitNotFoundError } from '../utils/errors.js';
import { childFinished, childStarted } from '../utils/signals.js';

const STDERR_TAIL_LIMIT = 64 * 1024;

/**
 * Marker set in the environment of every Git process this tool starts. If a `git`
 * wrapper on PATH re-enters git-workflow, the CLI and the shell function see it and
 * refuse to recurse.
 */
export const ACTIVE_MARKER = 'GIT_WORKFLOW_ACTIVE';

/**
 * Every executable named `name` on PATH, in lookup order (absolute entries only).
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 */
export function findAllOnPath(name, env = process.env) {
  const found = [];
  for (const directory of (env.PATH ?? '').split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile() && !found.includes(candidate)) found.push(candidate);
    } catch {
      // not present or not executable
    }
  }
  return found;
}

/**
 * Resolve the Git executable to an absolute path.
 *
 * $GIT_WORKFLOW_GIT_BINARY wins; otherwise PATH is searched. Relative PATH entries
 * (".", "bin", "") are skipped so a `git` file in the current directory is never run.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveGitBinary(env = process.env) {
  return env.GIT_WORKFLOW_GIT_BINARY || findAllOnPath('git', env)[0] || null;
}

const exitCodeFromSignal = (signal) => {
  const number = signal ? osConstants.signals[signal] : undefined;
  return number ? 128 + number : 1;
};

const toSpawnError = (binary, error) => (error?.code === 'ENOENT' ? new GitNotFoundError(binary) : error);

/**
 * @typedef {object} GitResult
 * @property {number} code
 * @property {string | Buffer} stdout
 * @property {string} stderr
 * @property {string | null} signal
 *
 * @typedef {object} Terminal Where interactive commands (commit, push) read and write.
 * @property {'inherit' | 'ignore'} [stdin]
 * @property {NodeJS.WritableStream} [stdout]
 * @property {NodeJS.WritableStream} [stderr]
 */

/**
 * Runs Git in one working directory.
 *
 * Every command is executed with `spawn(binary, argsArray)`, never through a shell, so
 * user input cannot be interpreted as shell syntax. Instances are immutable: `at()` and
 * `withEnv()` return new clients.
 */
export class GitClient {
  #cwd;
  #env;
  #binary;
  #terminal;

  /**
   * @param {object} [options]
   * @param {string} [options.cwd] Working directory for every command.
   * @param {NodeJS.ProcessEnv} [options.env] Environment passed to Git.
   * @param {string} [options.binary] Git executable (default: $GIT_WORKFLOW_GIT_BINARY or "git" on PATH).
   * @param {Terminal} [options.terminal] Defaults to the real terminal.
   */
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

  /** Same client, different working directory. */
  at(directory) {
    return new GitClient({ cwd: directory, env: this.#env, binary: this.#binary, terminal: this.#terminal });
  }

  /** Same client with extra environment variables (e.g. GIT_INDEX_FILE). */
  withEnv(extra) {
    return new GitClient({
      cwd: this.#cwd,
      env: { ...this.#env, ...extra },
      binary: this.#binary,
      terminal: this.#terminal,
    });
  }

  /**
   * Run Git and capture its output. Never throws for a non-zero exit code.
   *
   * Commands whose output is parsed must never block on a credential prompt or take
   * optional locks that could disturb an IDE running Git.
   *
   * @param {string[]} args
   * @param {{ input?: Buffer | string, encoding?: 'utf8' | 'buffer' }} [options]
   * @returns {Promise<GitResult>}
   */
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
        child.stdin.on('error', () => {}); // Git may exit before reading everything.
        child.stdin.end(input);
      }
    });
  }

  /**
   * Run Git and return stdout; throws GitError on a non-zero exit code.
   * @param {string[]} args
   * @param {{ input?: Buffer | string, encoding?: 'utf8' | 'buffer', trim?: boolean }} [options]
   */
  async output(args, options = {}) {
    const result = await this.run(args, options);
    if (result.code !== 0) {
      const detail = result.stderr.trim().split('\n').filter(Boolean).pop() || `exit code ${result.code}`;
      throw new GitError(`git ${args[0]} failed: ${detail}`, { args, code: result.code, stderr: result.stderr });
    }
    if (options.encoding === 'buffer') return result.stdout;
    return options.trim === false ? result.stdout : result.stdout.trim();
  }

  /**
   * Run Git and return the whole result; throws GitError (with the full command) on a
   * non-zero exit code.
   * @param {string[]} args
   * @param {{ input?: Buffer | string, encoding?: 'utf8' | 'buffer' }} [options]
   */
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

  /**
   * Run a Git command that talks to the user directly (commit hooks, push credentials,
   * progress output). stdin/stdout are connected to the terminal; stderr is forwarded
   * live and its tail is kept so failures can be classified afterwards.
   *
   * While the child runs, SIGINT is left to the child (the terminal sends it to the
   * whole foreground process group) so that this process can report the outcome.
   *
   * @param {string[]} args
   * @returns {Promise<{ code: number, signal: string | null, stderr: string }>}
   */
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
