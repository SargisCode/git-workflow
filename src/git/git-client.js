import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { currentOperation } from '../engine/context.js';
import { detachForTreeKill, terminateTree } from '../engine/process.js';
import { ProgressReader, stripProgress } from '../engine/progress.js';
import { GitError, GitNotFoundError, OperationCancelledError, OperationTimeoutError } from '../utils/errors.js';

const STDERR_TAIL_LIMIT = 64 * 1024;

export function pathEntries(env = process.env, platform = process.platform) {
  const key = platform === 'win32' ? Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH' : 'PATH';
  const pathModule = platform === 'win32' ? path.win32 : path.posix;
  return (env[key] ?? '').split(pathModule.delimiter).filter((directory) => directory && pathModule.isAbsolute(directory));
}

export function executableNames(name, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || path.win32.extname(name)) return [name];
  const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((ext) => ext.toLowerCase());
  return extensions.map((ext) => `${name}${ext}`);
}

export function findAllOnPath(name, env = process.env, platform = process.platform) {
  const found = [];
  const pathModule = platform === 'win32' ? path.win32 : path.posix;
  for (const directory of pathEntries(env, platform)) {
    for (const candidateName of executableNames(name, env, platform)) {
      const candidate = pathModule.join(directory, candidateName);
      try {
        accessSync(candidate, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
        if (statSync(candidate).isFile() && !found.includes(candidate)) found.push(candidate);
      } catch {}
    }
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

function stopReason(signal) {
  const reason = signal?.reason;
  if (reason instanceof OperationCancelledError || reason instanceof OperationTimeoutError) return reason;
  return new OperationCancelledError();
}

function supervise({ signal, timeout }) {
  const operation = currentOperation();
  const signals = [signal, operation?.signal].filter(Boolean);
  if (Number.isFinite(timeout) && timeout > 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new OperationTimeoutError(Math.round(timeout / 1000))), timeout);
    timer.unref?.();
    signals.push(controller.signal);
    return { operation, signal: AbortSignal.any(signals), release: () => clearTimeout(timer) };
  }
  return { operation, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] ?? null, release: () => {} };
}

function watch(child, signal, onStop) {
  if (!signal) return () => {};
  const stop = () => {
    onStop(stopReason(signal));
    terminateTree(child);
  };
  if (signal.aborted) {
    stop();
    return () => {};
  }
  signal.addEventListener('abort', stop, { once: true });
  return () => signal.removeEventListener('abort', stop);
}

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

  run(args, { input, encoding = 'utf8', signal, timeout, onStdout, onStderr, onProgress } = {}) {
    const supervision = supervise({ signal, timeout });
    const startedAt = Date.now();
    const report = onProgress ?? supervision.operation?.reportProgress?.bind(supervision.operation);
    const progress = report ? new ProgressReader(report) : null;
    return new Promise((resolve, reject) => {
      if (supervision.signal?.aborted) {
        supervision.release();
        reject(stopReason(supervision.signal));
        return;
      }
      let child;
      try {
        child = spawn(this.#binary, args, {
          cwd: this.#cwd,
          env: {
            ...this.#env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_PAGER: 'cat',
            PAGER: 'cat',
          },
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: Boolean(supervision.signal) && detachForTreeKill(),
        });
      } catch (error) {
        supervision.release();
        reject(toSpawnError(this.#binary, error));
        return;
      }
      let stopped = null;
      const unwatch = watch(child, supervision.signal, (reason) => (stopped ??= reason));
      const out = [];
      const err = [];
      child.stdout.on('data', (chunk) => {
        out.push(chunk);
        onStdout?.(chunk);
      });
      child.stderr.on('data', (chunk) => {
        err.push(chunk);
        progress?.push(chunk);
        onStderr?.(chunk);
      });
      let settled = false;
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        unwatch();
        supervision.release();
        reject(toSpawnError(this.#binary, error));
      });
      const settle = (code, exitSignal) => {
        if (settled) return;
        settled = true;
        unwatch();
        supervision.release();
        progress?.end();
        const stdout = Buffer.concat(out);
        const result = {
          code: code ?? exitCodeFromSignal(exitSignal),
          signal: exitSignal,
          stdout: encoding === 'buffer' ? stdout : stdout.toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        };
        supervision.operation?.record?.({ args, cwd: this.#cwd, startedAt, finishedAt: Date.now(), code: result.code, stdout: encoding === 'buffer' ? `<${stdout.length} bytes>` : result.stdout, stderr: progress ? stripProgress(result.stderr) : result.stderr, stopped: stopped?.name ?? null });
        if (stopped) reject(stopped);
        else resolve(result);
      };
      child.on('exit', (code, exitSignal) => {
        if (!stopped) return;
        child.stdout.destroy();
        child.stderr.destroy();
        settle(code, exitSignal);
      });
      child.on('close', settle);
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

  interactive(args, { signal, timeout } = {}) {
    const stdin = this.#terminal.stdin ?? 'inherit';
    const stdout = this.#terminal.stdout ?? process.stdout;
    const stderr = this.#terminal.stderr ?? process.stderr;
    const supervision = supervise({ signal, timeout });
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      if (supervision.signal?.aborted) {
        supervision.release();
        reject(stopReason(supervision.signal));
        return;
      }
      const pipeStdout = stdout !== process.stdout;
      let child;
      try {
        child = spawn(this.#binary, args, {
          cwd: this.#cwd,
          env: this.#env,
          stdio: [stdin, pipeStdout ? 'pipe' : 'inherit', 'pipe'],
          windowsHide: true,
          detached: Boolean(supervision.signal) && detachForTreeKill(),
        });
      } catch (error) {
        supervision.release();
        reject(toSpawnError(this.#binary, error));
        return;
      }
      let stopped = null;
      const unwatch = watch(child, supervision.signal, (reason) => (stopped ??= reason));
      let tail = '';
      let outTail = '';
      if (pipeStdout) {
        child.stdout.on('data', (chunk) => {
          stdout.write(chunk);
          outTail = (outTail + chunk.toString('utf8')).slice(-STDERR_TAIL_LIMIT);
        });
      }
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
        unwatch();
        supervision.release();
        process.off('SIGTERM', forwardTerm);
        callback();
      };
      child.on('error', (error) => finish(() => reject(toSpawnError(this.#binary, error))));
      child.on('exit', () => {
        if (!stopped) return;
        child.stdout?.destroy();
        child.stderr.destroy();
        finish(() => reject(stopped));
      });
      child.on('close', (code, exitSignal) =>
        finish(() => {
          const exit = code ?? exitCodeFromSignal(exitSignal);
          supervision.operation?.record?.({ args, cwd: this.#cwd, startedAt, finishedAt: Date.now(), code: exit, stdout: outTail, stderr: tail, stopped: stopped?.name ?? null });
          if (stopped) reject(stopped);
          else resolve({ code: exit, signal: exitSignal, stderr: tail });
        }),
      );
    });
  }
}
