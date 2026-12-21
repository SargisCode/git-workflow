import { spawn } from 'node:child_process';

const DEFAULT_LIMIT = 16 * 1024 * 1024;

export function execute(executable, args = [], { cwd, env = process.env, timeout = 15_000, limit = DEFAULT_LIMIT, input = null, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    const out = [];
    const err = [];
    let size = 0;
    let stopped = null;
    const stop = (reason) => {
      if (stopped) return;
      stopped = reason;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop('timeout'), timeout);
    const onAbort = () => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const collect = (list) => (chunk) => {
      size += chunk.length;
      if (size > limit) stop('output-limit');
      else list.push(chunk);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    const release = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', (error) => {
      release();
      reject(error);
    });
    child.on('close', (code, exitSignal) => {
      release();
      resolve({ code: stopped ? null : code, signal: exitSignal, stopped, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    if (input !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}
