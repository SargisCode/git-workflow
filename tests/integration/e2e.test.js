import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIXTURES,
  PACKAGE_ROOT,
  cleanupTemp,
  createRemote,
  createRepo,
  git,
  tempDir,
} from '../helpers/repo.js';

afterEach(cleanupTemp);

const BIN = path.join(PACKAGE_ROOT, 'bin', 'git-workflow.js');
const cli = (args, cwd) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });

function definitionOfDoneRepo() {
  const repo = createRepo();
  const remote = createRemote();
  repo.git(['remote', 'add', 'origin', remote]);
  repo.git(['push', '-q', '-u', 'origin', 'main']);
  repo.git(['switch', '-q', '-c', 'feature/authentication']);
  repo.git(['push', '-q', '-u', 'origin', 'feature/authentication']);
  repo.write('backend/auth.js', 'export const path = "/api/v2/auth";\n');
  repo.write('frontend/app.js', 'unrelated work in progress\n');
  return { repo, remote };
}

describe('end-to-end through the real executable', () => {
  it('add → commit → push with flags (non-interactive)', () => {
    const { repo, remote } = definitionOfDoneRepo();

    const add = cli(['add', '.', '--area', 'backend', '--yes'], repo.dir);
    expect(add.status, add.stderr).toBe(0);
    expect(add.stdout).toContain('Successfully staged backend changes.');

    const commit = cli(
      ['commit', '--type', 'fix', '--message', 'authentication endpoint path', '--yes'],
      repo.dir,
    );
    expect(commit.status, commit.stderr).toBe(0);

    const push = cli(['push', '--yes'], repo.dir);
    expect(push.status, push.stderr).toBe(0);

    expect(git(remote, ['log', '-1', '--format=%s', 'feature/authentication'])).toBe(
      'fix(backend): authentication endpoint path',
    );
    expect(repo.git(['status', '--porcelain'])).toBe(' M frontend/app.js');
  });

  it('fails closed without a terminal instead of guessing', () => {
    const { repo } = definitionOfDoneRepo();
    const result = cli(['add', '.'], repo.dir);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Input required: project area');
    expect(repo.staged()).toEqual([]);
  });

  it('prints help and version', () => {
    expect(cli(['--help'], PACKAGE_ROOT).stdout).toContain('Usage: git-workflow');
    expect(cli(['--version'], PACKAGE_ROOT).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(cli(['frobnicate'], PACKAGE_ROOT).status).toBe(2);
  });
});

const python =
  spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0 ? 'python3' : null;
const shells = ['zsh', 'bash'].filter((shell) => spawnSync(shell, ['-c', 'exit 0']).status === 0);

const DOWN = '\u001b[B';
const ENTER = '\r';

/** Type into the real interactive UI through the shell function, in a pseudo-terminal. */
function typeInto(shell, cwd, command, steps) {
  const stepsFile = path.join(tempDir('gw-pty-'), 'steps.json');
  writeFileSync(stepsFile, JSON.stringify(steps));
  const rc = path.join(PACKAGE_ROOT, 'shell', `git-workflow.${shell}`);
  const shellArgs = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
  return spawnSync(
    python,
    [
      path.join(FIXTURES, 'pty-driver.py'),
      stepsFile,
      '--',
      shell,
      ...shellArgs,
      `. "${rc}"; ${command}`,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, TERM: 'xterm-256color', COLUMNS: '100', LINES: '40' },
      timeout: 60_000,
    },
  );
}

describe.skipIf(!python).each(shells)(
  'definition of done, typed into a real terminal (%s)',
  (shell) => {
    it('git add . → backend, git commit → fix + description, git push → yes', () => {
      const { repo, remote } = definitionOfDoneRepo();

      const add = typeInto(shell, repo.dir, 'git add .', [
        ['Select project area', DOWN + ENTER], // frontend → backend
        ['Stage 1 file from backend\\?', ENTER], // ❯ Yes
      ]);
      expect(add.status, add.stdout).toBe(0);
      for (const label of [
        'SMART GIT WORKFLOW',
        'Git changes detected',
        'frontend',
        'backend',
        'package',
        'docs',
        'all',
        'cancel',
      ]) {
        expect(add.stdout).toContain(label);
      }
      expect(add.stdout).toContain('✔ Successfully staged backend changes.');
      expect(add.stdout).toContain('Selected scope: backend');
      expect(repo.staged()).toEqual(['M\tbackend/auth.js']);

      const commit = typeInto(shell, repo.dir, 'git commit', [
        ['Select commit type', DOWN + ENTER], // feat (suggested, first) → fix
        ['Enter commit description', `authentication endpoint path${ENTER}`],
        ['Create commit\\?', ENTER], // ❯ Yes
      ]);
      expect(commit.status, commit.stdout).toBe(0);
      expect(commit.stdout).toContain('COMMIT PREVIEW');
      expect(commit.stdout).toContain('Detected scope: backend');
      expect(commit.stdout).toMatch(
        /Suggested commit type: feat \(the branch name "feature\/authentication"/,
      );
      expect(commit.stdout).toContain('fix(backend): authentication endpoint path');
      expect(repo.lastMessage()).toBe('fix(backend): authentication endpoint path');

      const push = typeInto(shell, repo.dir, 'git push', [['Push changes\\?', ENTER]]);
      expect(push.status, push.stdout).toBe(0);
      expect(push.stdout).toMatch(/Branch: +feature\/authentication/);
      expect(push.stdout).toMatch(/Upstream: +origin\/feature\/authentication/);
      expect(git(remote, ['log', '-1', '--format=%s', 'feature/authentication'])).toBe(
        'fix(backend): authentication endpoint path',
      );

      // Untouched: the unrelated change is still only in the working tree.
      expect(repo.git(['status', '--porcelain'])).toBe(' M frontend/app.js');
    });

    it('Ctrl+C in the area menu changes nothing', () => {
      const { repo } = definitionOfDoneRepo();
      const before = repo.index();
      const result = typeInto(shell, repo.dir, 'git add .', [['Select project area', '\u0003']]);
      expect(result.status).toBe(130);
      expect(repo.index()).toBe(before);
    });
  },
);
