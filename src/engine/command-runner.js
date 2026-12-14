import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import path from 'node:path';
import { findAllOnPath } from '../git/git-client.js';
import { MissingDependencyError, UsageError } from '../utils/errors.js';
import { detachForTreeKill } from './process.js';
import { exitCodeFromSignal, stopReason, supervise, watch } from './supervision.js';

const OUTPUT_LIMIT = 1024 * 1024;
const WINDOWS_DIRECT = new Set(['.exe', '.com']);
const WINDOWS_SCRIPT = new Set(['.bat', '.cmd']);
const READ_ONLY_GIT = new Set(['status', 'log', 'show', 'diff', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'ls-remote', 'blame', 'describe', 'shortlog', 'cat-file', 'grep', 'for-each-ref', 'show-ref', 'merge-base', 'name-rev', 'count-objects', 'fsck', 'verify-commit', 'verify-tag', 'version', 'help']);
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
export const SHELL_WARNING = 'Runs through the system shell: quotes, variables, wildcards, pipes and ";" are interpreted, so only run text you wrote or fully trust.';

const hasControl = (value) => /[\0]/.test(value);

export function parseCommandLine(text) {
  if (typeof text !== 'string') throw new UsageError('Enter a command.');
  if (/[\0\r\n]/.test(text)) throw new UsageError('A command must be a single line without control characters.');
  const args = [];
  let current = '';
  let started = false;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) current += text[(i += 1)];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(current);
      current = '';
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote) throw new UsageError(`The command has an unclosed ${quote === '"' ? 'double' : 'single'} quote.`);
  if (started) args.push(current);
  if (args.length === 0) throw new UsageError('Enter a command.');
  return args;
}

function gitSubcommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (GIT_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return null;
}

export function classifyCommand({ argv = null, shell = false } = {}) {
  if (shell) return { mayModify: true, reason: 'Shell commands can do anything, including changing the repository.' };
  const [program = '', ...args] = argv ?? [];
  const name = path.basename(program.replaceAll('\\', '/')).replace(/\.exe$/i, '').toLowerCase();
  if (name === 'git') {
    if (args.some((arg) => arg === '-c' || arg.startsWith('--config-env'))) return { mayModify: true, reason: 'Git configuration overrides can run other programs.' };
    const sub = gitSubcommand(args);
    if (sub && READ_ONLY_GIT.has(sub)) return { mayModify: false, reason: `"git ${sub}" only reads the repository.` };
    return { mayModify: true, reason: sub ? `"git ${sub}" may change the repository.` : 'This Git command may change the repository.' };
  }
  return { mayModify: true, reason: 'Programs other than Git may change the repository.' };
}

function isExecutableFile(file, platform) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsKind(file) {
  const extension = path.win32.extname(file).toLowerCase();
  if (WINDOWS_DIRECT.has(extension)) return 'direct';
  if (WINDOWS_SCRIPT.has(extension)) return 'script';
  return 'other';
}

function windowsScriptRefusal(program) {
  return new UsageError(`"${program}" is a Windows batch script, which can only run through the shell.`, {
    hint: 'Turn on "Run through the shell" for this command if you trust it, or call an .exe directly.',
  });
}

function collector(limit) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (size >= limit) {
        truncated = true;
        return;
      }
      const room = limit - size;
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (piece.length < chunk.length) truncated = true;
      chunks.push(piece);
      size += piece.length;
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
    get truncated() {
      return truncated;
    },
  };
}

export class CommandRunner {
  #env;
  #platform;

  constructor({ env = process.env, platform = process.platform } = {}) {
    this.#env = env;
    this.#platform = platform;
  }

  resolve(program, { cwd } = {}) {
    if (typeof program !== 'string' || !program.trim()) throw new UsageError('Name the program to run.');
    if (hasControl(program)) throw new UsageError('The program name contains a control character.');
    if (program.startsWith('-')) throw new UsageError('The program name cannot start with "-".');
    const pathModule = this.#platform === 'win32' ? path.win32 : path.posix;
    const explicit = pathModule.isAbsolute(program) || program.includes('/') || (this.#platform === 'win32' && program.includes('\\'));
    let file;
    if (explicit) {
      if (!pathModule.isAbsolute(program)) {
        if (!cwd) throw new UsageError(`"${program}" is a relative path, but no folder was given to resolve it in.`);
        file = pathModule.resolve(cwd, program);
        const inside = pathModule.relative(cwd, file);
        if (inside.startsWith('..') || pathModule.isAbsolute(inside)) throw new UsageError(`"${program}" points outside the repository.`, { hint: 'Use an absolute path for programs outside the repository.' });
      } else {
        file = program;
      }
      if (!isExecutableFile(file, this.#platform)) {
        throw new MissingDependencyError(program, { hint: this.#platform === 'win32' ? 'Check the path.' : 'Check the path and that the file is executable (chmod +x).' });
      }
      if (this.#platform === 'win32') {
        const kind = windowsKind(file);
        if (kind === 'script') throw windowsScriptRefusal(program);
        if (kind !== 'direct') throw new UsageError(`"${program}" is not a Windows program (.exe or .com).`, { hint: 'Run scripts through their interpreter, for example: node script.js, or turn on "Run through the shell".' });
      }
      return file;
    }
    const found = findAllOnPath(program, this.#env, this.#platform).filter((candidate) => isExecutableFile(candidate, this.#platform));
    if (this.#platform === 'win32') {
      const direct = found.find((candidate) => windowsKind(candidate) === 'direct');
      if (direct) return direct;
      if (found.some((candidate) => windowsKind(candidate) === 'script')) throw windowsScriptRefusal(program);
    } else if (found.length) {
      return found[0];
    }
    throw new MissingDependencyError(program, { hint: 'Install it, or give its full path.' });
  }

  run({ argv = null, shell = false, script = null, cwd, env = {}, input, timeout, signal, onStdout, onStderr } = {}) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return Promise.reject(new UsageError('Commands run in a repository folder; none was given.'));
    let program;
    let args;
    let spawnOptions;
    if (shell === true) {
      if (argv !== null) return Promise.reject(new UsageError('Give either an argument list or a shell script, not both.'));
      if (typeof script !== 'string' || !script.trim()) return Promise.reject(new UsageError('Enter the shell command to run.'));
      if (hasControl(script)) return Promise.reject(new UsageError('The shell command contains a control character.'));
      program = script;
      args = [];
      spawnOptions = { shell: true };
    } else {
      if (shell !== false) return Promise.reject(new UsageError('"shell" must be true or false.'));
      if (script !== null) return Promise.reject(new UsageError('A shell script needs "Run through the shell" to be turned on.'));
      if (!Array.isArray(argv) || argv.length === 0 || argv.some((arg) => typeof arg !== 'string')) return Promise.reject(new UsageError('Give the program and its arguments as a list of text values.'));
      if (argv.some(hasControl)) return Promise.reject(new UsageError('An argument contains a control character.'));
      try {
        program = this.resolve(argv[0], { cwd });
      } catch (error) {
        return Promise.reject(error);
      }
      args = argv.slice(1);
      spawnOptions = { shell: false };
    }
    const supervision = supervise({ signal, timeout });
    const startedAt = Date.now();
    const label = shell ? 'sh' : argv[0];
    return new Promise((resolve, reject) => {
      if (supervision.signal?.aborted) {
        supervision.release();
        reject(stopReason(supervision.signal));
        return;
      }
      let child;
      try {
        child = spawn(program, args, {
          ...spawnOptions,
          cwd,
          env: { ...this.#env, ...env, GIT_TERMINAL_PROMPT: '0' },
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: Boolean(supervision.signal) && detachForTreeKill(this.#platform),
        });
      } catch (error) {
        supervision.release();
        reject(error);
        return;
      }
      let stopped = null;
      const unwatch = watch(child, supervision.signal, (reason) => (stopped ??= reason));
      const out = collector(OUTPUT_LIMIT);
      const err = collector(OUTPUT_LIMIT);
      child.stdout.on('data', (chunk) => {
        out.push(chunk);
        onStdout?.(chunk);
      });
      child.stderr.on('data', (chunk) => {
        err.push(chunk);
        onStderr?.(chunk);
      });
      let settled = false;
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        unwatch();
        supervision.release();
        reject(error?.code === 'ENOENT' ? new MissingDependencyError(label) : error);
      });
      const settle = (code, exitSignal) => {
        if (settled) return;
        settled = true;
        unwatch();
        supervision.release();
        const result = {
          program: shell ? null : program,
          args: shell ? [] : args,
          shell: Boolean(shell),
          script: shell ? script : null,
          code: code ?? exitCodeFromSignal(exitSignal),
          signal: exitSignal,
          stdout: out.text(),
          stderr: err.text(),
          truncated: out.truncated || err.truncated,
          durationMs: Date.now() - startedAt,
        };
        supervision.operation?.record?.({ program: shell ? 'shell' : label, args: shell ? [script] : args, shell: Boolean(shell), cwd, startedAt, finishedAt: Date.now(), code: result.code, stdout: result.stdout, stderr: result.stderr, stopped: stopped?.name ?? null });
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
}
