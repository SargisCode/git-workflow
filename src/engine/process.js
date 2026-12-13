import { spawn } from 'node:child_process';

const GRACE_MS = 2000;

export const detachForTreeKill = (platform = process.platform) => platform !== 'win32';

export function terminateTree(child, { platform = process.platform, grace = GRACE_MS } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => child.kill());
    } catch {
      child.kill();
    }
    return;
  }
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {}
    }
  };
  signalGroup('SIGTERM');
  const timer = setTimeout(() => signalGroup('SIGKILL'), grace);
  timer.unref?.();
  child.once('close', () => clearTimeout(timer));
}
