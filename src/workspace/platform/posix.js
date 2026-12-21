import { accessSync, constants, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execute } from '../core/exec.js';
import { descendants, parsePs } from './process-table.js';

const COMMON_SHELLS = ['/bin/zsh', '/bin/bash', '/usr/bin/fish', '/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/bin/sh'];

const executable = (file) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export class PosixPlatform {
  detached = true;

  constructor({ env = process.env } = {}) {
    this.env = { ...env, LC_ALL: 'C' };
  }

  async processes() {
    const result = await execute('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,pcpu=,rss=,lstart=,comm='], { env: this.env, timeout: 10_000 });
    return parsePs(result.stdout);
  }

  async tree(pid) {
    return descendants(await this.processes(), pid);
  }

  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  }

  signal(entries, { rootPid = null, force = false } = {}) {
    const name = force ? 'SIGKILL' : 'SIGTERM';
    const send = (pid) => {
      try {
        process.kill(pid, name);
      } catch {}
    };
    if (rootPid > 1 && entries.some((entry) => entry.pgid === rootPid)) send(-rootPid);
    for (const entry of entries) if (entry.pid > 1 && (rootPid === null || entry.pgid !== rootPid)) send(entry.pid);
  }

  defaultShell() {
    const fallback = process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
    const wanted = this.env.SHELL || os.userInfo().shell;
    return wanted && path.isAbsolute(wanted) && executable(wanted) ? wanted : fallback;
  }

  shells() {
    let listed = [];
    try {
      listed = readFileSync('/etc/shells', 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('/'));
    } catch {}
    return [...new Set([this.defaultShell(), ...listed, ...COMMON_SHELLS])].filter(executable);
  }

  shellArguments(shell) {
    return /(zsh|bash|fish)$/.test(shell) ? ['-l'] : [];
  }
}
