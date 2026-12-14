import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { parseSubmoduleStatus } from '../../src/git/submodules.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);
beforeAll(() => execFileSync('git', ['config', '--global', 'protocol.file.allow', 'always']));

async function workspaceFor(dir) {
  const opened = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

const hookOf = (list, name) => list.hooks.find((hook) => hook.name === name);
const posix = process.platform !== 'win32';

describe('hooks manager', () => {
  it('creates, edits, turns off and on a hook without deleting it', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    let list = await workspace.hooksList();
    expect(list.dir).toBe(path.join(repo.dir, '.git', 'hooks'));
    expect(list.managed).toBe(true);
    expect(hookOf(list, 'pre-commit').state).toBe('missing');

    const fresh = await workspace.hookRead({ name: 'pre-commit' });
    expect(fresh).toMatchObject({ exists: false, hash: null });
    await workspace.hookWrite({ name: 'pre-commit', text: '#!/bin/sh\nexit 1\n', hash: null });
    list = await workspace.hooksList();
    expect(hookOf(list, 'pre-commit')).toMatchObject({ state: 'enabled', executable: true, willRun: true });
    repo.write('a.txt', 'a\n');
    repo.git(['add', 'a.txt']);
    if (posix) expect(() => repo.git(['commit', '-q', '-m', 'blocked'])).toThrow();

    await workspace.hookSetEnabled({ name: 'pre-commit', enabled: false });
    expect(hookOf(await workspace.hooksList(), 'pre-commit').state).toBe('disabled');
    expect(readFileSync(path.join(repo.dir, '.git', 'hooks', 'pre-commit.disabled'), 'utf8')).toBe('#!/bin/sh\nexit 1\n');
    repo.git(['commit', '-q', '-m', 'allowed']);

    const disabled = await workspace.hookRead({ name: 'pre-commit' });
    await workspace.hookWrite({ name: 'pre-commit', text: '#!/bin/sh\nexit 0\n', hash: disabled.hash });
    await workspace.hookSetEnabled({ name: 'pre-commit', enabled: true });
    expect(hookOf(await workspace.hooksList(), 'pre-commit')).toMatchObject({ state: 'enabled', willRun: true });
    expect(readFileSync(path.join(repo.dir, '.git', 'hooks', 'pre-commit'), 'utf8')).toBe('#!/bin/sh\nexit 0\n');
  });

  it.skipIf(!posix)('shows and changes whether a hook is executable', async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo.dir, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\n', { mode: 0o644 });
    const workspace = await workspaceFor(repo.dir);
    expect(hookOf(await workspace.hooksList(), 'commit-msg')).toMatchObject({ state: 'enabled', executable: false, willRun: false });
    await workspace.hookSetExecutable({ name: 'commit-msg', executable: true });
    expect(statSync(path.join(repo.dir, '.git', 'hooks', 'commit-msg')).mode & 0o111).not.toBe(0);
  });

  it('refuses unknown hooks, stale edits and hooks outside the repository', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    await expect(workspace.hookRead({ name: '../config' })).rejects.toThrow(/hooks Git knows/);
    await workspace.hookWrite({ name: 'pre-push', text: '#!/bin/sh\n', hash: null });
    await expect(workspace.hookWrite({ name: 'pre-push', text: 'x', hash: null })).rejects.toThrow(/changed on disk/);

    repo.git(['config', 'core.hooksPath', '.husky hooks']);
    let list = await workspace.hooksList();
    expect(list).toMatchObject({ dir: path.join(repo.dir, '.husky hooks'), configured: '.husky hooks', managed: true, shared: true });

    const outside = tempDir('gw-hooks-');
    repo.git(['config', 'core.hooksPath', outside]);
    list = await workspace.hooksList();
    expect(list.managed).toBe(false);
    await expect(workspace.hookWrite({ name: 'pre-commit', text: '#!/bin/sh\n', hash: null })).rejects.toThrow(/outside this repository/);
    expect(existsSync(path.join(outside, 'pre-commit'))).toBe(false);
  });
});

describe('submodules', () => {
  function library(name = 'lib ñ') {
    const lib = createRepo({ files: { 'lib.txt': 'v1\n' } });
    return { lib, name };
  }

  it('adds, lists, updates, syncs and removes a submodule', async () => {
    const repo = createRepo();
    const { lib } = library();
    const workspace = await workspaceFor(repo.dir);
    await workspace.submoduleAdd({ url: lib.dir, path: 'vendor/lib ñ' });
    repo.git(['commit', '-q', '-m', 'add submodule']);
    let { submodules } = await workspace.submodules();
    expect(submodules).toHaveLength(1);
    expect(submodules[0]).toMatchObject({ path: 'vendor/lib ñ', state: 'ok', url: lib.dir, changes: 0, nested: false });

    lib.write('lib.txt', 'v2\n');
    lib.git(['commit', '-q', '-am', 'v2']);
    execFileSync('git', ['-C', path.join(repo.dir, 'vendor/lib ñ'), 'pull', '-q', 'origin', 'HEAD']);
    expect((await workspace.submodules()).submodules[0].state).toBe('moved');
    await workspace.submoduleUpdate({ paths: ['vendor/lib ñ'] });
    expect((await workspace.submodules()).submodules[0].state).toBe('ok');

    repo.git(['config', 'submodule.vendor/lib ñ.url', '/somewhere/else']);
    await workspace.submoduleSync({});
    ({ submodules } = await workspace.submodules());
    expect(submodules[0].configuredUrl).toBe(lib.dir);

    writeFileSync(path.join(repo.dir, 'vendor/lib ñ', 'lib.txt'), 'local edit\n');
    await expect(workspace.submoduleRemove({ path: 'vendor/lib ñ' })).rejects.toThrow(/uncommitted changes/);
    expect(readFileSync(path.join(repo.dir, 'vendor/lib ñ', 'lib.txt'), 'utf8')).toBe('local edit\n');
    execFileSync('git', ['-C', path.join(repo.dir, 'vendor/lib ñ'), 'checkout', '--', 'lib.txt']);
    await workspace.submoduleRemove({ path: 'vendor/lib ñ' });
    expect(existsSync(path.join(repo.dir, 'vendor/lib ñ'))).toBe(false);
    expect((await workspace.submodules()).submodules).toEqual([]);
  });

  it('initializes nested submodules recursively in a fresh clone, and deinitializes safely', async () => {
    const inner = createRepo({ files: { 'inner.txt': '1\n' } });
    const middle = createRepo({ files: { 'middle.txt': '1\n' } });
    middle.git(['submodule', 'add', '-q', inner.dir, 'inner']);
    middle.git(['commit', '-q', '-m', 'inner']);
    const top = createRepo();
    top.git(['submodule', 'add', '-q', middle.dir, 'middle']);
    top.git(['commit', '-q', '-m', 'middle']);
    const clone = path.join(tempDir('gw-clone-'), 'top copy');
    execFileSync('git', ['clone', '-q', top.dir, clone]);

    const workspace = await workspaceFor(clone);
    expect((await workspace.submodules()).submodules.map((entry) => [entry.path, entry.state])).toEqual([['middle', 'uninitialized']]);
    await workspace.submoduleInit({ recursive: true });
    const { submodules } = await workspace.submodules();
    expect(submodules.map((entry) => [entry.path, entry.state, entry.nested])).toEqual([
      ['middle', 'ok', false],
      ['middle/inner', 'ok', true],
    ]);
    await expect(workspace.submoduleRemove({ path: 'middle/inner' })).rejects.toThrow(/belongs to the submodule middle/);

    await workspace.submoduleDeinit({ path: 'middle' });
    expect((await workspace.submodules()).submodules.map((entry) => entry.state)).toEqual(['uninitialized']);
    expect(existsSync(path.join(clone, 'middle', 'middle.txt'))).toBe(false);
  });

  it('refuses bad addresses and paths', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    await expect(workspace.submoduleAdd({ url: 'ext::sh -c touch% /tmp/x', path: 'x' })).rejects.toThrow();
    await expect(workspace.submoduleAdd({ url: 'https://user:token@example.com/r.git', path: 'x' })).rejects.toThrow(/password or token/);
    await expect(workspace.submoduleAdd({ url: '../sibling.git', path: '../outside' })).rejects.toThrow(/inside the repository/);
    await expect(workspace.submoduleAdd({ url: '../sibling.git', path: '--force' })).rejects.toThrow(/inside the repository/);
    await expect(workspace.submoduleAdd({ url: '../sibling.git', path: 'frontend' })).rejects.toThrow(/already exists/);
  });

  it('parses submodule status lines', () => {
    expect(parseSubmoduleStatus('-abc123 lib a\n+def456 sub (v1.0)\n abc000 ok (heads/main)\nUfff111 conflicted\n')).toEqual([
      { flag: '-', state: 'uninitialized', label: 'Not initialized', sha: 'abc123', path: 'lib a', describe: null },
      { flag: '+', state: 'moved', label: 'Checked out at a different commit than recorded', sha: 'def456', path: 'sub', describe: 'v1.0' },
      { flag: ' ', state: 'ok', label: 'Up to date', sha: 'abc000', path: 'ok', describe: 'heads/main' },
      { flag: 'U', state: 'conflict', label: 'Merge conflict', sha: 'fff111', path: 'conflicted', describe: null },
    ]);
  });
});
