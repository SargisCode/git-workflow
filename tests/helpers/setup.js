import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const home = mkdtempSync(path.join(tmpdir(), 'git-workflow-home-'));
writeFileSync(
  path.join(home, '.gitconfig'),
  [
    '[user]',
    '\tname = Test User',
    '\temail = test@example.invalid',
    '[init]',
    '\tdefaultBranch = main',
    '[commit]',
    '\tgpgsign = false',
    '[core]',
    '\tautocrlf = false',
    '[advice]',
    '\tdetachedHead = false',
    '',
  ].join('\n'),
);

for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_') || key === 'ZDOTDIR') delete process.env[key];
}
Object.assign(process.env, {
  HOME: home,
  GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_EDITOR: 'true',
  NO_COLOR: '1',
  LC_ALL: 'C',
});

function stopGpg() {
  if (!existsSync(path.join(home, '.gnupg'))) return;
  try {
    execFileSync('gpgconf', ['--kill', 'all'], { stdio: 'ignore', timeout: 10000, windowsHide: true });
  } catch {}
}

afterAll(() => {
  stopGpg();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
