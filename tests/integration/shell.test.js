import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIXTURES,
  PACKAGE_ROOT,
  cleanupTemp,
  createRemote,
  createRepo,
  tempDir,
} from '../helpers/repo.js';

afterEach(cleanupTemp);

const available = (shell) => spawnSync(shell, ['-c', 'exit 0']).status === 0;
const SHELLS = ['bash', 'zsh'].filter(available);

function runShell(shell, script, { cwd, env = {} } = {}) {
  const args = shell === 'bash' ? ['--noprofile', '--norc', '-c', script] : ['-f', '-c', script];
  return spawnSync(shell, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}

/** Source the integration, then run `command` with a stub CLI that records its argv. */
const REAL_CLI = path.join(PACKAGE_ROOT, 'bin', 'git-workflow.js');

function withIntegration(shell, cwd, command, env = {}) {
  const log = path.join(tempDir('gw-stub-'), 'calls.log');
  writeFileSync(log, '');
  const result = runShell(shell, `. "$GW_FILE"\n${command}`, {
    cwd,
    env: {
      GW_FILE: path.join(PACKAGE_ROOT, 'shell', `git-workflow.${shell}`),
      GIT_WORKFLOW_CLI: path.join(FIXTURES, 'stub-cli.js'),
      GIT_WORKFLOW_NODE: process.execPath,
      GIT_WORKFLOW_REQUIRE_TTY: '0',
      STUB_LOG: log,
      ...env,
    },
  });
  const records = readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const calls = records.map((record) => record.argv);
  return { ...result, calls, records };
}

describe.each(SHELLS)('%s integration', (shell) => {
  it('defines git as a function and keeps native git reachable', () => {
    const result = runShell(
      shell,
      `. "$GW_FILE"; ${shell === 'bash' ? 'type -t git' : 'whence -w git'}; command git --version`,
      {
        env: { GW_FILE: path.join(PACKAGE_ROOT, 'shell', `git-workflow.${shell}`) },
      },
    );
    expect(result.stdout).toMatch(/function/);
    expect(result.stdout).toMatch(/git version \d/);
  });

  it.each([
    ['git add .', ['add', '.']],
    ['git commit', ['commit']],
    ['git push', ['push']],
  ])('intercepts exactly "%s"', (command, argv) => {
    const repo = createRepo();
    const result = withIntegration(shell, repo.dir, command);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([argv]);
  });

  it('intercepts from a nested directory of a configured repository', () => {
    const repo = createRepo();
    const result = withIntegration(shell, path.join(repo.dir, 'backend'), 'git add .');
    expect(result.calls).toEqual([['add', '.']]);
  });

  it('delegates every other form to native git with arguments preserved', () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.write('frontend/my file (1).js', 'x\n');
    repo.write('backend/server.js', 'changed\n');
    const script = [
      'git add -- "frontend/my file (1).js"',
      'git add -p </dev/null >/dev/null 2>&1',
      'git add . --dry-run >/dev/null',
      'git -C . add . --dry-run >/dev/null',
      'git commit -q -m "multi word; $(echo no) \'quoted\' \\"double\\""',
      'git commit -q --amend -m "amended: keep  spaces  & $HOME literal-ish"',
      'git push -q --force-with-lease 2>/dev/null',
      'git status --short >/dev/null',
      'git log -1 --format=%B',
    ].join('\n');

    // The real CLI: "git add <args>" reaches it and, without isolated staging areas, runs
    // exactly the native command; every other form never reaches it.
    const result = withIntegration(shell, repo.dir, script, { GIT_WORKFLOW_CLI: REAL_CLI });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(`amended: keep  spaces  & ${process.env.HOME} literal-ish`);
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD'])).toBe('frontend/my file (1).js');
    expect(repo.git(['status', '--porcelain'])).toBe(' M backend/server.js');
    expect(repo.git(['--git-dir', remote, 'rev-parse', 'main'])).toBe(repo.head());
  });

  it('passes the exact argv through (no word splitting or globbing)', () => {
    const repo = createRepo();
    repo.write('a b.txt', 'x\n');
    repo.write('ab.txt', 'x\n');
    const result = withIntegration(
      shell,
      repo.dir,
      'git add -- "a b.txt" "*.nomatch" 2>/dev/null; git diff --cached --name-only',
      { GIT_WORKFLOW_CLI: REAL_CLI },
    );
    expect(result.stdout.trim()).toBe('');
    const ok = withIntegration(
      shell,
      repo.dir,
      'git add -- "a b.txt"; git diff --cached --name-only',
      { GIT_WORKFLOW_CLI: REAL_CLI },
    );
    expect(ok.stdout.trim()).toBe('a b.txt');
  });

  it('sends "git add <args>" (for isolated staging) and the three workflow forms to the CLI, nothing else', () => {
    const repo = createRepo();
    const result = withIntegration(
      shell,
      repo.dir,
      [
        'git add -- "x y.js"',
        'git add -p web',
        'git add .',
        'git add',
        'git -C . add web',
        'git commit -m x',
        'git status --short',
        'git stage web',
      ].join('; '),
    );
    expect(result.calls).toEqual([['add', '--', 'x y.js'], ['add', '-p', 'web'], ['add', '.']]);
  });

  it('intercepts in repositories without a configuration (configuration is optional)', () => {
    const repo = createRepo({ config: null });
    const result = withIntegration(shell, repo.dir, 'git commit');
    expect(result.calls).toEqual([['commit']]);
  });

  it('with GIT_WORKFLOW_MODE=configured, unconfigured repositories get native git (real CLI)', () => {
    const repo = createRepo({ config: null });
    repo.write('frontend/app.js', 'changed\n');
    repo.write('backend/server.js', 'changed\n');
    const result = withIntegration(shell, repo.dir, 'git add .', {
      GIT_WORKFLOW_MODE: 'configured',
      GIT_WORKFLOW_CLI: path.join(PACKAGE_ROOT, 'bin', 'git-workflow.js'),
    });
    expect(result.status).toBe(0);
    expect(repo.staged()).toEqual(['M\tbackend/server.js', 'M\tfrontend/app.js']);
  });

  it('uses native git outside a working tree (plain directory, bare repository)', () => {
    const plain = tempDir('gw-plain-');
    const outside = withIntegration(shell, plain, 'git commit 2>&1; echo "code=$?"');
    expect(outside.calls).toEqual([]);
    expect(outside.stdout).toMatch(/not a git repository/i);

    const bare = createRemote();
    expect(withIntegration(shell, bare, 'git push 2>/dev/null; true').calls).toEqual([]);
  });

  it('prevents recursion: calls made from a Git process started by git-workflow go to native git', () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'changed\n');
    const result = withIntegration(shell, repo.dir, 'git add .', { GIT_WORKFLOW_ACTIVE: '1' });
    expect(result.calls).toEqual([]);
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
  });

  it('tells the CLI which shell integration started it', () => {
    const repo = createRepo();
    const result = withIntegration(shell, repo.dir, 'git push; git-workflow doctor');
    expect(result.records).toEqual([
      { argv: ['push'], shell },
      { argv: ['doctor'], shell },
    ]);
  });

  it('can be switched off with GIT_WORKFLOW_MODE=off', () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'changed\n');
    const result = withIntegration(shell, repo.dir, 'git add .', { GIT_WORKFLOW_MODE: 'off' });
    expect(result.calls).toEqual([]);
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
  });

  it('uses native git when not attached to a terminal (scripts, pipes, IDEs)', () => {
    const repo = createRepo();
    const result = withIntegration(
      shell,
      repo.dir,
      'git commit -q --allow-empty -m script; git commit 2>&1 | head -1',
      {
        GIT_WORKFLOW_REQUIRE_TTY: '1',
      },
    );
    expect(result.calls).toEqual([]);
    expect(result.stdout).toMatch(/nothing to commit|On branch/);
  });

  it('propagates the CLI exit code', () => {
    const repo = createRepo();
    const result = withIntegration(shell, repo.dir, 'git add .; echo "code=$?"', {
      STUB_EXIT: '3',
    });
    expect(result.stdout).toContain('code=3');
  });

  it('fails closed (stages nothing) when the CLI cannot be found', () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'changed\n');
    const result = withIntegration(shell, repo.dir, 'git add .; echo "code=$?"', {
      GIT_WORKFLOW_CLI: '/nonexistent/cli.js',
    });
    expect(result.stdout).toContain('code=127');
    expect(result.stderr).toContain('nothing was done');
    expect(repo.staged()).toEqual([]);
  });

  it('keeps "git add <path>" native when Node.js cannot be found ("git add ." still fails closed)', () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'changed\n');
    repo.write('backend/server.js', 'changed\n');
    const env = { GIT_WORKFLOW_NODE: '/nonexistent/node' };
    const add = withIntegration(shell, repo.dir, 'git add frontend/app.js; echo "code=$?"', env);
    expect(add.stdout).toContain('code=0');
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
    const all = withIntegration(shell, repo.dir, 'git add .; echo "code=$?"', env);
    expect(all.stdout).toContain('code=127');
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
  });

  it('runs native git in an unregistered repository when the configuration is invalid (real CLI)', () => {
    const home = tempDir('gw-home-');
    mkdirSync(path.join(home, 'config', 'global'), { recursive: true });
    writeFileSync(path.join(home, 'config', 'global', 'config'), '[commit]\n\tconfirm = maybe\n');
    const repo = createRepo({ config: null });
    repo.write('frontend/app.js', 'changed\n');
    repo.write('backend/server.js', 'changed\n');
    const env = { GIT_WORKFLOW_HOME: home, GIT_WORKFLOW_CLI: REAL_CLI };

    const one = withIntegration(shell, repo.dir, 'git add frontend/app.js; echo "code=$?"', env);
    expect(one.stdout).toContain('code=0');
    expect(one.stderr).toContain('configuration problem');
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
    const all = withIntegration(shell, repo.dir, 'git add .; echo "code=$?"', env);
    expect(all.stdout).toContain('code=0');
    expect(repo.staged()).toEqual(['M\tbackend/server.js', 'M\tfrontend/app.js']);

    // Once the repository is registered, the same problem stops the workflow: nothing runs.
    mkdirSync(path.join(home, 'config', 'repositories'), { recursive: true });
    writeFileSync(path.join(home, 'config', 'repositories', 'mine.conf'), `[repository]\n\tmatch = "path:${repo.dir}"\n`);
    repo.git(['reset', '-q']);
    const registered = withIntegration(shell, repo.dir, 'git add frontend/app.js; echo "code=$?"', env);
    expect(registered.stdout).not.toContain('code=0');
    expect(registered.stdout + registered.stderr).toContain('confirm');
    expect(repo.staged()).toEqual([]);
  });

  it('is not broken by an existing alias named git', () => {
    const repo = createRepo();
    const setup =
      shell === 'bash'
        ? 'shopt -s expand_aliases; alias git="command git"'
        : 'alias git="command git"';
    const result = runShell(shell, `${setup}\n. "$GW_FILE" && echo loaded`, {
      cwd: repo.dir,
      env: { GW_FILE: path.join(PACKAGE_ROOT, 'shell', `git-workflow.${shell}`) },
    });
    expect(result.stdout).toContain('loaded');
  });
});

describe('install.sh / uninstall.sh', () => {
  const install = path.join(PACKAGE_ROOT, 'install.sh');
  const ORIGINAL =
    '# my settings\nexport EDITOR=vim\nalias gs="git status"\ngco() { git checkout "$@"; }\n';

  function sandbox(shell = '/bin/zsh') {
    const home = tempDir('gw-home-');
    const env = { ...process.env, HOME: home, SHELL: shell, GIT_WORKFLOW_INSTALL_SKIP_DEPS: '1' };
    delete env.ZDOTDIR;
    delete env.GIT_WORKFLOW_HOME;
    return { home, env, prefix: path.join(home, '.git-workflow') };
  }
  const sh = (script, args, env, extra = {}) =>
    spawnSync('/bin/sh', [script, ...args], { env, encoding: 'utf8', ...extra });
  const backups = (home, base) =>
    readdirSync(home).filter((name) => name.startsWith(`${base}.git-workflow-backup.`));
  const rc = (home, name = '.zshrc') => readFileSync(path.join(home, name), 'utf8');

  it('installs the program into ~/.git-workflow and appends one marked block (zsh)', () => {
    const { home, env, prefix } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), ORIGINAL);

    const result = sh(install, ['--yes'], env);

    expect(result.status).toBe(0);
    for (const entry of ['bin/git-workflow.js', 'src/index.js', 'shell/git-workflow.zsh',
      'shell/git-workflow.bash', 'install.sh', 'uninstall.sh', 'README.md',
      'config/global/config', 'config/repositories', 'state']) {
      expect(existsSync(path.join(prefix, entry))).toBe(true);
    }
    expect(lstatSync(path.join(prefix, 'state')).mode & 0o777).toBe(0o700);
    const text = rc(home);
    expect(text.startsWith(ORIGINAL)).toBe(true);
    expect(text.match(/# >>> git-workflow >>>/g)).toHaveLength(1);
    expect(text).toContain(`export GIT_WORKFLOW_HOME='${prefix}'`);
    const [backup] = backups(home, '.zshrc');
    expect(readFileSync(path.join(home, backup), 'utf8')).toBe(ORIGINAL);
  });

  it('installs working runtime dependencies (real npm ci) and the installed CLI runs', () => {
    const { env, prefix } = sandbox();
    delete env.GIT_WORKFLOW_INSTALL_SKIP_DEPS;
    const result = sh(install, ['--no-shell'], env);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path.join(prefix, 'node_modules', '@inquirer', 'prompts'))).toBe(true);
    expect(existsSync(path.join(prefix, 'node_modules', 'vitest'))).toBe(false);
    const version = spawnSync(process.execPath, [path.join(prefix, 'bin', 'git-workflow.js'), '--version'], {
      env,
      encoding: 'utf8',
    });
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  }, 120_000);

  it('is idempotent and never overwrites configuration or state on update', () => {
    const { home, env, prefix } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), ORIGINAL);
    sh(install, ['--yes'], env);
    const once = rc(home);
    writeFileSync(path.join(prefix, 'config/global/config'), '[push]\n\tconfirm = false\n');
    writeFileSync(path.join(prefix, 'config/repositories/mine.conf'), '[repository]\n\tmatch = path:/x\n');
    writeFileSync(path.join(prefix, 'state', `${'a'.repeat(64)}.json`), '{}');

    const again = sh(install, ['--yes'], env);

    expect(again.status).toBe(0);
    expect(again.stdout).toContain('already installed');
    expect(again.stdout).toContain('Keeping your global configuration');
    expect(rc(home)).toBe(once);
    expect(readFileSync(path.join(prefix, 'config/global/config'), 'utf8')).toBe('[push]\n\tconfirm = false\n');
    expect(existsSync(path.join(prefix, 'config/repositories/mine.conf'))).toBe(true);
    expect(existsSync(path.join(prefix, 'state', `${'a'.repeat(64)}.json`))).toBe(true);
  });

  it('updates an existing block from an older installation in place (no duplicate entry)', () => {
    const { home, env, prefix } = sandbox();
    const old = [
      '# >>> git-workflow >>>',
      '# Installed by /old/place/shell/install.sh',
      "export GIT_WORKFLOW_HOME='/old/place'",
      '[ -f "$GIT_WORKFLOW_HOME/shell/git-workflow.zsh" ] && . "$GIT_WORKFLOW_HOME/shell/git-workflow.zsh"',
      '# <<< git-workflow <<<',
    ].join('\n');
    const before = `${ORIGINAL}\n${old}\nexport AFTER=1\n`;
    writeFileSync(path.join(home, '.zshrc'), before);

    const result = sh(install, ['--yes'], env);

    expect(result.status).toBe(0);
    const text = rc(home);
    expect(text.match(/# >>> git-workflow >>>/g)).toHaveLength(1);
    expect(text).not.toContain('/old/place');
    expect(text).toContain(`export GIT_WORKFLOW_HOME='${prefix}'`);
    expect(text.startsWith(`${ORIGINAL}\n# >>> git-workflow >>>`)).toBe(true);
    expect(text.endsWith('# <<< git-workflow <<<\nexport AFTER=1\n')).toBe(true);
    expect(readFileSync(path.join(home, backups(home, '.zshrc')[0]), 'utf8')).toBe(before);
  });

  it('ignores GIT_WORKFLOW_HOME from the environment (never installs into an old location)', () => {
    const { home, env, prefix } = sandbox();
    const elsewhere = tempDir('gw-old-');
    const result = sh(install, ['--no-shell'], { ...env, GIT_WORKFLOW_HOME: elsewhere });
    expect(result.status).toBe(0);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(path.join(prefix, 'bin', 'git-workflow.js'))).toBe(true);
    expect(existsSync(path.join(home, '.zshrc'))).toBe(false);
  });

  it('refuses to edit a startup file with duplicated markers', () => {
    const { home, env } = sandbox();
    const broken = '# >>> git-workflow >>>\n# <<< git-workflow <<<\n# >>> git-workflow >>>\n# <<< git-workflow <<<\n';
    writeFileSync(path.join(home, '.zshrc'), broken);
    const result = sh(install, ['--yes'], env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('fix it by hand');
    expect(rc(home)).toBe(broken);
  });

  it.each(SHELLS)('keeps existing aliases and functions working in %s', (shell) => {
    const { home, env } = sandbox(`/bin/${shell}`);
    const file = path.join(home, shell === 'zsh' ? '.zshrc' : '.bashrc');
    writeFileSync(file, ORIGINAL);
    sh(install, ['--shell', shell, '--rc-file', file, '--yes'], env);
    const repo = createRepo();

    const script = `. "${file}"\n${shell === 'bash' ? 'type -t git; type -t gco; alias gs' : 'whence -w git gco; alias gs'}\neval 'gco -q -b feature; gs --short; git rev-parse --abbrev-ref HEAD'`;
    const result = spawnSync(
      shell,
      shell === 'bash'
        ? ['--noprofile', '--norc', '-O', 'expand_aliases', '-c', script]
        : ['-f', '-c', script],
      { cwd: repo.dir, env: { ...env, GIT_WORKFLOW_REQUIRE_TTY: '1' }, encoding: 'utf8' },
    );

    expect(result.stderr).toBe('');
    expect(result.stdout).toMatch(/function/);
    expect(result.stdout).toMatch(/gs=.?git status/);
    expect(result.stdout.trim().split('\n').pop()).toBe('feature');
  });

  it('targets ~/.bashrc for bash (or an existing ~/.bash_profile on macOS)', () => {
    const { home, env } = sandbox('/bin/bash');
    if (process.platform === 'darwin')
      writeFileSync(path.join(home, '.bash_profile'), 'export A=1\n');

    sh(install, ['--yes'], env);

    const target = process.platform === 'darwin' ? '.bash_profile' : '.bashrc';
    expect(rc(home, target)).toContain('shell/git-workflow.bash');
  });

  it('never modifies a startup file without confirmation when no terminal is available', () => {
    const { home, env } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), ORIGINAL);

    const result = sh(install, [], env, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('no terminal available');
    expect(rc(home)).toBe(ORIGINAL);
    expect(backups(home, '.zshrc')).toEqual([]);
  });

  it('--print and --no-shell leave startup files alone', () => {
    const { home, env } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), ORIGINAL);
    expect(sh(install, ['--print'], env).stdout).toContain('# >>> git-workflow >>>');
    const noShell = sh(install, ['--no-shell'], env);
    expect(noShell.status).toBe(0);
    expect(noShell.stdout).toContain('shell/git-workflow.zsh');
    expect(rc(home)).toBe(ORIGINAL);
    expect(backups(home, '.zshrc')).toEqual([]);
  });

  it('warns about an existing git alias', () => {
    const { home, env } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), 'alias git=hub\n');
    const result = sh(install, ['--yes'], env);
    expect(result.stderr).toContain('alias named "git"');
  });

  it('uninstall restores the original file exactly and keeps a backup', () => {
    const { home, env, prefix } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), ORIGINAL);
    sh(install, ['--yes'], env);

    const result = sh(path.join(prefix, 'uninstall.sh'), ['--yes'], env);

    expect(result.status).toBe(0);
    expect(rc(home)).toBe(ORIGINAL);
    expect(backups(home, '.zshrc').length).toBeGreaterThanOrEqual(2);
    expect(existsSync(path.join(prefix, 'bin', 'git-workflow.js'))).toBe(true);
  });

  it('uninstall --remove-files deletes only program files and keeps config and state', () => {
    const { home, env, prefix } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), ORIGINAL);
    sh(install, ['--yes'], env);
    writeFileSync(path.join(prefix, 'config/repositories/mine.conf'), '[repository]\n\tmatch = path:/x\n');
    writeFileSync(path.join(prefix, 'notes.txt'), 'mine\n');

    const result = sh(path.join(prefix, 'uninstall.sh'), ['--yes', '--remove-files'], env);

    expect(result.status).toBe(0);
    expect(rc(home)).toBe(ORIGINAL);
    expect(readdirSync(prefix).sort()).toEqual(['config', 'notes.txt', 'state']);
    expect(existsSync(path.join(prefix, 'config/global/config'))).toBe(true);
    expect(existsSync(path.join(prefix, 'config/repositories/mine.conf'))).toBe(true);
  });

  it('uninstall preserves a symlinked startup file', () => {
    const { home, env, prefix } = sandbox();
    const real = path.join(tempDir('gw-dotfiles-'), 'zshrc');
    writeFileSync(real, ORIGINAL);
    symlinkSync(real, path.join(home, '.zshrc'));
    sh(install, ['--yes'], env);
    expect(lstatSync(path.join(home, '.zshrc')).isSymbolicLink()).toBe(true);

    sh(path.join(prefix, 'uninstall.sh'), ['--yes'], env);

    expect(lstatSync(path.join(home, '.zshrc')).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf8')).toBe(ORIGINAL);
  });

  it('uninstall is a no-op when nothing is installed', () => {
    const { home, env } = sandbox();
    writeFileSync(path.join(home, '.zshrc'), ORIGINAL);
    const result = sh(path.join(PACKAGE_ROOT, 'uninstall.sh'), ['--yes'], env);
    expect(result.stdout).toContain('not installed');
    expect(rc(home)).toBe(ORIGINAL);
    expect(existsSync(path.join(home, '.bashrc'))).toBe(false);
  });
});
