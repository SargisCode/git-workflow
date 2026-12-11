import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatRepositoryConfig } from '../../src/config/format.js';
import {
  PACKAGE_ROOT,
  cleanupTemp,
  createRemote,
  createRepo,
  git,
  run,
  tempDir,
} from '../helpers/repo.js';
import { WorkflowHome } from '../../src/config/home.js';

afterEach(cleanupTemp);

const BASIC_FILES = { 'web/a.js': '1\n', 'api/b.js': '1\n', 'docs/c.md': '1\n' };

function writeRepoFile(name, matches, settings = {}) {
  const file = path.join(new WorkflowHome(process.env).repositoriesDir, `${name}.conf`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, formatRepositoryConfig({ matches, settings }));
  return file;
}

function writeGlobal(text) {
  const file = new WorkflowHome(process.env).globalConfigFile;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

async function shown(dir) {
  const result = await run(['config', '--json'], { cwd: dir });
  if (result.code !== 0) throw new Error(result.output);
  return JSON.parse(result.output);
}

/** A repository at <new temp dir>/<name>, created with the given files. */
function namedRepo(name, files = BASIC_FILES) {
  const dir = path.join(tempDir('gw-named-'), name);
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'chore: initial commit']);
  return dir;
}

/** Every path inside a directory whose name mentions git-workflow. */
function workflowArtifacts(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (/git-workflow/i.test(entry.name)) found.push(full);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
    }
  };
  walk(dir);
  return found;
}

describe('repository identification', () => {
  it('gives two repositories with the same directory name their own configuration', async () => {
    const first = namedRepo('shop');
    const second = namedRepo('shop');
    writeRepoFile('shop-one', [`path:${first}`], { areas: { storefront: { paths: ['web/'] } } });
    writeRepoFile('shop-two', [`path:${second}`], { areas: { server: { paths: ['api/'] } } });

    expect((await shown(first)).areas.map((a) => a.name)).toEqual(['storefront']);
    expect((await shown(second)).areas.map((a) => a.name)).toEqual(['server']);
    expect((await shown(path.join(second, 'api'))).matchedBy).toBe(`path:${second}`);
  });

  it('does not match by directory name alone', async () => {
    const dir = namedRepo('shop');
    writeRepoFile('shop', [`path:${path.join(tempDir('gw-other-'), 'shop')}`], {
      areas: { wrong: { paths: ['web/'] } },
    });
    const config = await shown(dir);
    expect(config.file).toBeNull();
    expect(config.areas.map((a) => a.name)).toEqual(['api', 'docs', 'web']);
  });

  it('matches every clone of a remote, whatever URL form the clone uses', async () => {
    const a = namedRepo('a');
    const b = namedRepo('b');
    git(a, ['remote', 'add', 'origin', 'git@github.com:Acme/Shop.git']);
    git(b, ['remote', 'add', 'upstream', 'https://github.com/acme/shop']);
    writeRepoFile('shop', ['remote:https://github.com/acme/shop.git'], {
      areas: { web: { paths: ['web/'] } },
    });

    expect((await shown(a)).matchedBy).toBe('remote:github.com/acme/shop');
    expect((await shown(b)).matchedBy).toBe('remote:github.com/acme/shop');
  });

  it('matches by root commit, including an abbreviated id', async () => {
    const dir = namedRepo('x');
    const root = git(dir, ['rev-list', '--max-parents=0', 'HEAD']);
    writeRepoFile('by-root', [`root-commit:${root.slice(0, 10)}`], { areas: { web: { paths: ['web/'] } } });
    expect((await shown(dir)).matchedBy).toBe(`root-commit:${root.slice(0, 10)}`);
  });

  it('prefers the most specific match: path over remote over root commit', async () => {
    const dir = namedRepo('x');
    git(dir, ['remote', 'add', 'origin', 'https://example.com/team/x.git']);
    const root = git(dir, ['rev-list', '--max-parents=0', 'HEAD']);
    writeRepoFile('1-root', [`root-commit:${root}`], { areas: { r: { paths: ['web/'] } } });
    writeRepoFile('2-remote', ['remote:example.com/team/x'], { areas: { m: { paths: ['web/'] } } });
    expect((await shown(dir)).areas.map((a) => a.name)).toEqual(['m']);
    writeRepoFile('3-path', [`path:${dir}`], { areas: { p: { paths: ['web/'] } } });
    expect((await shown(dir)).areas.map((a) => a.name)).toEqual(['p']);
  });

  it('refuses to guess when two files match equally well, and stages nothing', async () => {
    const dir = namedRepo('x');
    writeRepoFile('one', [`path:${dir}`]);
    writeRepoFile('two', [`path:${dir}/`]);
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');

    const result = await run(['add', '.', '--area', 'all', '--yes'], { cwd: dir });

    expect(result.code).toBe(2);
    expect(result.output).toContain('More than one repository configuration matches');
    expect(result.output).toContain('one.conf');
    expect(result.output).toContain('two.conf');
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('gives linked worktrees the configuration of their repository, with separate state', async () => {
    const dir = namedRepo('main-repo');
    writeRepoFile('main', [`path:${dir}`], { areas: { web: { paths: ['web/'] } } });
    const worktree = path.join(tempDir('gw-wt-'), 'feature tree');
    git(dir, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    expect((await shown(worktree)).matchedBy).toBe(`path:${dir}`);

    writeFileSync(path.join(worktree, 'web/a.js'), 'in worktree\n');
    expect((await run(['add', '.', '--area', 'web', '--yes'], { cwd: worktree })).code).toBe(0);
    writeFileSync(path.join(dir, 'web/a.js'), 'in main\n');
    expect((await run(['add', '.', '--area', 'web', '--yes'], { cwd: dir })).code).toBe(0);
    const states = readdirSync(path.join(process.env.HOME, '.git-workflow', 'state'));
    expect(states).toHaveLength(2);
    expect(workflowArtifacts(worktree)).toEqual([]);
    expect(workflowArtifacts(dir)).toEqual([]);
  });
});

describe('global and repository settings', () => {
  it('uses global defaults and lets a repository override them', async () => {
    writeGlobal('[commit]\n\ttype = feat\n\ttype = fix\n\tconfirm = false\n[push]\n\tconfirm = false\n');
    const plain = namedRepo('plain');
    const custom = namedRepo('custom');
    writeRepoFile('custom', [`path:${custom}`], {
      areas: { web: { paths: ['web/'] } },
      commit: { types: [{ type: 'wip', description: 'Work in progress' }] },
      push: { confirm: true },
    });

    const a = await shown(plain);
    expect(a.commit.types.map((t) => t.type)).toEqual(['feat', 'fix']);
    expect(a.commit.confirm).toBe(false);
    expect(a.push.confirm).toBe(false);

    const b = await shown(custom);
    expect(b.commit.types).toEqual([{ type: 'wip', description: 'Work in progress' }]);
    expect(b.commit.confirm).toBe(false);
    expect(b.push.confirm).toBe(true);
  });

  it('reports a broken global file with every problem', async () => {
    writeGlobal('[area "web"]\n\tpath = web/\n[push]\n\tconfirm = sometimes\n');
    const result = await run(['config'], { cwd: namedRepo('x') });
    expect(result.code).toBe(2);
    expect(result.output).toContain('areas belong in a repository file');
  });

  it('resolves the mode: environment > repository > global > "configured"', async () => {
    const dir = namedRepo('x');
    expect((await shown(dir)).mode).toBe('configured');
    writeGlobal('[workflow]\n\tmode = on\n');
    expect((await shown(dir)).mode).toBe('on');
    writeRepoFile('x', [`path:${dir}`], { workflow: { mode: 'off' } });
    expect((await shown(dir)).mode).toBe('off');
    const forced = await run(['config', '--json'], {
      cwd: dir,
      env: { ...process.env, GIT_WORKFLOW_MODE: 'on' },
    });
    expect(JSON.parse(forced.output).mode).toBe('on');
  });
});

describe('global command integration (real CLI through the shell function)', () => {
  const SHELLS = ['bash', 'zsh'].filter((s) => spawnSync(s, ['-c', 'exit 0']).status === 0);

  function viaShell(shell, cwd, command, env = {}) {
    const file = path.join(PACKAGE_ROOT, 'shell', `git-workflow.${shell}`);
    const args = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
    return spawnSync(shell, [...args, `. "${file}"\n${command}`], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_WORKFLOW_REQUIRE_TTY: '0', GIT_WORKFLOW_NODE: process.execPath, ...env },
    });
  }

  it.each(SHELLS)('%s: a repository with mode = off runs the native command', (shell) => {
    const dir = namedRepo('x');
    writeRepoFile('x', [`path:${dir}`], { workflow: { mode: 'off' } });
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');
    writeFileSync(path.join(dir, 'docs/new.md'), 'new\n');

    const result = viaShell(shell, dir, 'git add .; echo "code=$?"');

    expect(result.stdout).toContain('code=0');
    expect(git(dir, ['diff', '--cached', '--name-only']).split('\n')).toEqual(['docs/new.md', 'web/a.js']);
  });

  it.each(SHELLS)('%s: with global mode = configured, only configured repositories start the workflow', (shell) => {
    writeGlobal('[workflow]\n\tmode = configured\n');
    const plain = namedRepo('plain');
    const configured = namedRepo('configured');
    writeRepoFile('configured', [`path:${configured}`], { areas: { web: { paths: ['web/'] } } });
    for (const dir of [plain, configured]) writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');

    expect(viaShell(shell, plain, 'git add .; echo "code=$?"').stdout).toContain('code=0');
    expect(git(plain, ['diff', '--cached', '--name-only'])).toBe('web/a.js');

    // The workflow starts and, without a terminal, asks for --area instead of guessing.
    const workflow = viaShell(shell, configured, 'git add . 2>&1; echo "code=$?"');
    expect(workflow.stdout).toMatch(/--area/);
    expect(workflow.stdout).toContain('code=2');
    expect(git(configured, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it.each(SHELLS)('%s: by default (no global file), only registered repositories start the workflow', (shell) => {
    expect(existsSync(new WorkflowHome(process.env).globalConfigFile)).toBe(false);
    const plain = namedRepo('plain');
    const registered = namedRepo('registered');
    writeRepoFile('registered', [`path:${registered}`], { areas: { web: { paths: ['web/'] } } });
    for (const dir of [plain, registered]) writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');

    // Unregistered: native "git add ." runs and stages everything, as if git-workflow were absent.
    const native = viaShell(shell, plain, 'git add . 2>&1; echo "code=$?"');
    expect(native.stdout).toContain('code=0');
    expect(native.stdout).not.toMatch(/git-workflow|area/i);
    expect(git(plain, ['diff', '--cached', '--name-only'])).toBe('web/a.js');

    // Registered: the workflow starts.
    const workflow = viaShell(shell, registered, 'git add . 2>&1; echo "code=$?"');
    expect(workflow.stdout).toMatch(/--area/);
    expect(git(registered, ['diff', '--cached', '--name-only'])).toBe('');
  });
});

describe('repositories stay untouched', () => {
  it('a full add → commit → push leaves no git-workflow files in the repository or its .git', async () => {
    const dir = namedRepo('clean');
    const remote = createRemote();
    git(dir, ['remote', 'add', 'origin', remote]);
    expect((await run(['init', '--yes'], { cwd: dir })).code).toBe(0);
    writeFileSync(path.join(dir, 'web/a.js'), 'feature\n');

    expect((await run(['add', '.', '--area', 'web', '--yes'], { cwd: dir })).code).toBe(0);
    const commit = await run(['commit', '--type', 'feat', '--message', 'add page', '--yes'], { cwd: dir });
    expect(commit.code).toBe(0);
    expect((await run(['push', '--yes', '--all', '--set-upstream'], { cwd: dir })).code).toBe(0);

    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('feat(web): add page');
    expect(git(remote, ['rev-parse', 'main'])).toBe(git(dir, ['rev-parse', 'HEAD']));
    expect(git(dir, ['status', '--porcelain', '--ignored'])).toBe('');
    expect(workflowArtifacts(dir)).toEqual([]);
    expect(workflowArtifacts(remote)).toEqual([]);
    expect(git(dir, ['config', '--local', '--list']).split('\n').filter((l) => /workflow|hookspath/i.test(l))).toEqual([]);
  });

  it('runs repository hooks (including a custom core.hooksPath) and changes no Git configuration', async () => {
    const dir = namedRepo('hooked');
    const hooks = path.join(dir, '.githooks');
    const log = path.join(tempDir('gw-hooklog-'), 'hooks.log');
    mkdirSync(hooks);
    for (const name of ['pre-commit', 'commit-msg']) {
      writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> "${log}"\n`);
      chmodSync(path.join(hooks, name), 0o755);
    }
    git(dir, ['add', '.githooks']);
    git(dir, ['commit', '-q', '-m', 'chore: hooks']);
    git(dir, ['config', 'core.hooksPath', '.githooks']);
    const globalBefore = readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8');
    const localBefore = git(dir, ['config', '--local', '--list']);
    writeRepoFile('hooked', [`path:${dir}`]);
    writeFileSync(path.join(dir, 'api/b.js'), 'changed\n');

    await run(['add', '.', '--area', 'api', '--yes'], { cwd: dir });
    const result = await run(['commit', '--type', 'fix', '--message', 'x', '--yes'], { cwd: dir });

    expect(result.code).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('pre-commit\ncommit-msg\n');
    expect(readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8')).toBe(globalBefore);
    expect(git(dir, ['config', '--local', '--list'])).toBe(localBefore);
  });

  it('a failing hook stops the commit and the workflow reports it', async () => {
    const dir = namedRepo('failing');
    writeFileSync(path.join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\necho "lint failed" >&2\nexit 1\n');
    chmodSync(path.join(dir, '.git/hooks/pre-commit'), 0o755);
    const head = git(dir, ['rev-parse', 'HEAD']);
    writeFileSync(path.join(dir, 'api/b.js'), 'changed\n');
    await run(['add', '.', '--area', 'api', '--yes'], { cwd: dir });

    const result = await run(['commit', '--type', 'fix', '--message', 'x', '--yes'], { cwd: dir });

    expect(result.code).not.toBe(0);
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(existsSync(path.join(dir, '.git', 'git-workflow'))).toBe(false);
  });
});
