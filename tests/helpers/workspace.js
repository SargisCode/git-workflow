import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import yaml from 'yaml';
import { DeveloperWorkspace } from '../../src/workspace/index.js';

export const posix = process.platform !== 'win32';

export const fakeCipher = {
  status: async () => ({ available: true, reason: null }),
  encrypt: async (value) => Buffer.from(value, 'utf8').toString('base64').split('').reverse().join(''),
  decrypt: async (value) => Buffer.from(value.split('').reverse().join(''), 'base64').toString('utf8'),
};

export async function until(check, { timeout = 15_000, label = 'the condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(25);
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export class WorkspaceFixture {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'Prism workspace ü-')));
  open = [];
  saved = [];
  env = { ...process.env };
  pty = null;

  workspace(options = {}) {
    const workspace = new DeveloperWorkspace({
      dataDir: path.join(this.root, 'data'),
      env: this.env,
      yaml,
      pty: this.pty,
      cipher: fakeCipher,
      host: {
        chooseDirectory: async () => null,
        gitOverview: async () => null,
        reveal: () => true,
        notify: (notification) => this.saved.push(notification),
        saveFile: async (file) => {
          this.saved.push(file);
          return { path: file.name };
        },
      },
      ...options,
    });
    this.open.push(workspace);
    return workspace;
  }

  project(name, files = {}) {
    const dir = path.join(this.root, 'projects', name);
    mkdirSync(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }
    return dir;
  }

  async close(workspace) {
    this.open = this.open.filter((entry) => entry !== workspace);
    return workspace.shutdown();
  }

  async dispose() {
    for (const workspace of this.open) {
      await workspace.processes.stopAll().catch(() => {});
      await workspace.shutdown().catch(() => {});
    }
    rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export const script = (code) => ({ executable: process.execPath, arguments: ['-e', code] });

export const serverScript = (port, extra = '') => script(`${extra}require('node:http').createServer((q,r)=>r.end('ok')).listen(${port},'127.0.0.1',()=>console.log('listening on ${port}'))`);

export const textOf = (workspace, id) => workspace.processes.getExecutionLogs(id).map((line) => line.text).join('\n');
