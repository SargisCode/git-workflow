import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import os from 'node:os';
import { execute } from '../core/exec.js';
import { PosixPlatform } from './posix.js';
import { parseLsof, parseSs } from './process-table.js';

const address4 = (hex) => [6, 4, 2, 0].map((index) => Number.parseInt(hex.slice(index, index + 2), 16)).join('.');

export function parseProcNetTcp(output, protocol) {
  return output
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((columns) => columns[3] === '0A')
    .map((columns) => {
      const [hex, port] = columns[1].split(':');
      return { port: Number.parseInt(port, 16), address: protocol === 'tcp' ? address4(hex) : '*', protocol, pid: null, process: null, inode: columns[9] ?? null };
    });
}

const entriesOf = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const socketOf = (file) => {
  try {
    return /^socket:\[(\d+)\]$/.exec(readlinkSync(file))?.[1] ?? null;
  } catch {
    return null;
  }
};

export function withOwners(listeners, root = '/proc') {
  const owners = new Map(listeners.filter((entry) => entry.inode).map((entry) => [entry.inode, null]));
  for (const pid of entriesOf(root).filter((name) => /^\d+$/.test(name))) {
    for (const descriptor of entriesOf(`${root}/${pid}/fd`)) {
      const inode = socketOf(`${root}/${pid}/fd/${descriptor}`);
      if (inode && owners.has(inode)) owners.set(inode, Number(pid));
    }
  }
  return listeners.map(({ inode, ...entry }) => {
    const pid = owners.get(inode) ?? null;
    if (!pid) return entry;
    try {
      return { ...entry, pid, process: readFileSync(`${root}/${pid}/comm`, 'utf8').trim() };
    } catch {
      return { ...entry, pid };
    }
  });
}

export class LinuxPlatform extends PosixPlatform {
  id = 'linux';
  fileManager = 'the file manager';
  secretStore = 'the system keyring (libsecret or KWallet)';

  async listeners() {
    const ss = await execute('ss', ['-H', '-ltnp'], { env: this.env, timeout: 10_000 }).catch(() => null);
    if (ss?.code === 0) return parseSs(ss.stdout);
    const lsof = await execute('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pctn'], { env: this.env, timeout: 15_000 }).catch(() => null);
    if (lsof?.stdout) return parseLsof(lsof.stdout);
    const read = (file, protocol) => {
      try {
        return parseProcNetTcp(readFileSync(file, 'utf8'), protocol);
      } catch {
        return [];
      }
    };
    return withOwners([...read('/proc/net/tcp', 'tcp'), ...read('/proc/net/tcp6', 'tcp6')]);
  }

  async memory() {
    const total = os.totalmem();
    try {
      const available = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))[1]) * 1024;
      return { total, used: total - available, source: '/proc/meminfo: total minus available' };
    } catch {
      return { total, used: total - os.freemem(), source: 'operating system' };
    }
  }
}
