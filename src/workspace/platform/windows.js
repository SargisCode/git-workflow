import { spawn } from 'node:child_process';
import os from 'node:os';
import { execute } from '../core/exec.js';
import { findExecutable } from '../core/executables.js';
import { descendants, parseNetstat } from './process-table.js';

const PROCESS_QUERY = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name,@{n="Started";e={if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}}} | ConvertTo-Json -Compress';

export function parseCimProcesses(output) {
  const rows = JSON.parse(output || '[]');
  return new Map(
    (Array.isArray(rows) ? rows : [rows]).map((row) => [
      row.ProcessId,
      { pid: row.ProcessId, ppid: row.ParentProcessId, pgid: null, zombie: false, cpu: null, memory: Number(row.WorkingSetSize ?? 0), startedAt: Number(row.Started ?? 0), command: row.Name ?? '' },
    ]),
  );
}

export class WindowsPlatform {
  id = 'win32';
  detached = false;
  fileManager = 'Explorer';
  secretStore = 'Windows Data Protection';

  constructor({ env = process.env } = {}) {
    this.env = env;
  }

  async processes() {
    const result = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROCESS_QUERY], { env: this.env, timeout: 20_000 });
    return parseCimProcesses(result.stdout.trim());
  }

  async tree(pid) {
    return descendants(await this.processes(), pid, { groups: false });
  }

  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  }

  signal(entries, { rootPid = null } = {}) {
    const pids = rootPid ? [rootPid] : entries.map((entry) => entry.pid);
    for (const pid of pids) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  }

  async listeners() {
    const result = await execute('netstat', ['-ano', '-p', 'TCP'], { env: this.env, timeout: 15_000 });
    return parseNetstat(result.stdout);
  }

  defaultShell() {
    return findExecutable('pwsh', { env: this.env }).path ?? findExecutable('powershell', { env: this.env }).path ?? this.env.ComSpec ?? 'cmd.exe';
  }

  shells() {
    return [...new Set([this.defaultShell(), ...['powershell', 'cmd', 'bash'].map((name) => findExecutable(name, { env: this.env }).path)])].filter(Boolean);
  }

  shellArguments() {
    return [];
  }

  async memory() {
    return { total: os.totalmem(), used: os.totalmem() - os.freemem(), source: 'operating system' };
  }
}
