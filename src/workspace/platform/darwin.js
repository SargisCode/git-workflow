import os from 'node:os';
import { execute } from '../core/exec.js';
import { PosixPlatform } from './posix.js';
import { parseLsof } from './process-table.js';

export function parseVmStat(output, total) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1] ?? 4096);
  const pages = (label) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(output)?.[1] ?? 0);
  const used = (pages('Anonymous pages') - pages('Pages purgeable') + pages('Pages wired down') + pages('Pages occupied by compressor')) * pageSize;
  return used > 0 && used <= total ? used : null;
}

export class DarwinPlatform extends PosixPlatform {
  id = 'darwin';
  fileManager = 'Finder';
  secretStore = 'macOS Keychain';

  async listeners() {
    const result = await execute('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pctn'], { env: this.env, timeout: 15_000 });
    return parseLsof(result.stdout);
  }

  async memory() {
    const total = os.totalmem();
    const result = await execute('vm_stat', [], { env: this.env, timeout: 5000 }).catch(() => null);
    return { total, used: (result && parseVmStat(result.stdout, total)) ?? total - os.freemem(), source: 'vm_stat: app, wired and compressed memory' };
  }
}
