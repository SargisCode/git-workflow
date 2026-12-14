import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { validateAttributes } from '../../src/git/repo-files.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

const valuesOf = (list, scope, key) => list.entries.filter((entry) => entry.scope === scope && entry.key === key).map((entry) => entry.value);

describe('git config editor', () => {
  it('lists settings with their scope and file, and edits only the chosen scope', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    let list = await workspace.configList();
    expect(list.files.local).toBe(path.join(repo.dir, '.git', 'config'));
    expect(list.files.global).toBe(process.env.GIT_CONFIG_GLOBAL);
    expect(valuesOf(list, 'global', 'user.name')).toEqual(['Test User']);

    await workspace.configSet({ scope: 'local', key: 'user.name', value: 'Ana Pérez' });
    list = await workspace.configList();
    expect(valuesOf(list, 'local', 'user.name')).toEqual(['Ana Pérez']);
    expect(valuesOf(list, 'global', 'user.name')).toEqual(['Test User']);
    expect(list.entries.find((entry) => entry.scope === 'local' && entry.key === 'user.name').file).toBe(list.files.local);

    await workspace.configUnset({ scope: 'local', key: 'user.name' });
    expect(valuesOf(await workspace.configList(), 'local', 'user.name')).toEqual([]);
  });

  it('adds, edits and removes one value of a multi-valued setting', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    await workspace.configAdd({ scope: 'local', key: 'remote.origin.fetch', value: '+refs/heads/a:refs/remotes/origin/a' });
    await workspace.configAdd({ scope: 'local', key: 'remote.origin.fetch', value: '+refs/heads/*:refs/remotes/origin/*' });
    await expect(workspace.configSet({ scope: 'local', key: 'remote.origin.fetch', value: 'x' })).rejects.toThrow(/several values/);
    await workspace.configSet({ scope: 'local', key: 'remote.origin.fetch', value: '+refs/heads/b:refs/remotes/origin/b', previous: '+refs/heads/a:refs/remotes/origin/a' });
    expect(valuesOf(await workspace.configList(), 'local', 'remote.origin.fetch')).toEqual(['+refs/heads/b:refs/remotes/origin/b', '+refs/heads/*:refs/remotes/origin/*']);
    await workspace.configUnset({ scope: 'local', key: 'remote.origin.fetch', value: '+refs/heads/*:refs/remotes/origin/*' });
    expect(valuesOf(await workspace.configList(), 'local', 'remote.origin.fetch')).toEqual(['+refs/heads/b:refs/remotes/origin/b']);
  });

  it('refuses system and unknown scopes, bad keys and multi-line values', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    await expect(workspace.configSet({ scope: 'system', key: 'user.name', value: 'x' })).rejects.toThrow(/administrator/);
    await expect(workspace.configSet({ scope: 'everywhere', key: 'user.name', value: 'x' })).rejects.toThrow(/where to save/);
    await expect(workspace.configSet({ scope: 'local', key: 'nosection', value: 'x' })).rejects.toThrow(/section\.name/);
    await expect(workspace.configSet({ scope: 'local', key: '--global', value: 'x' })).rejects.toThrow(/section\.name/);
    await expect(workspace.configSet({ scope: 'local', key: 'user.name', value: 'a\nb' })).rejects.toThrow(/single-line/);
    await expect(workspace.configSet({ scope: 'worktree', key: 'user.name', value: 'x' })).rejects.toThrow(/not turned on/);
    expect(valuesOf(await workspace.configList(), 'local', 'user.name')).toEqual([]);
  });

  it('writes worktree settings once they are turned on', async () => {
    const repo = createRepo();
    repo.git(['config', 'extensions.worktreeConfig', 'true']);
    const workspace = await workspaceFor(repo);
    await workspace.configSet({ scope: 'worktree', key: 'core.sparseCheckout', value: 'false' });
    const list = await workspace.configList();
    expect(list.files.worktree).toBe(path.join(repo.dir, '.git', 'config.worktree'));
    expect(valuesOf(list, 'worktree', 'core.sparsecheckout')).toEqual(['false']);
  });
});

describe('.gitignore and .gitattributes editors', () => {
  it('previews which files a pattern would ignore and keeps tracked files tracked', async () => {
    const repo = createRepo({ files: { 'src/app.js': '1\n', 'logs ñ/old.log': 'x\n' } });
    repo.write('build out/a.js', '1\n');
    repo.write('debug.log', 'x\n');
    const workspace = await workspaceFor(repo);
    const preview = await workspace.ignorePreview({ text: '*.log\nbuild out/\n' });
    expect(preview.ignored.sort()).toEqual(['build out/', 'debug.log']);
    expect(preview.tracked).toEqual(['logs ñ/old.log']);

    const file = await workspace.repoFileRead({ kind: 'gitignore' });
    expect(file.exists).toBe(false);
    await workspace.repoFileWrite({ kind: 'gitignore', text: '*.log\n', hash: file.hash });
    expect(readFileSync(path.join(repo.dir, '.gitignore'), 'utf8')).toBe('*.log\n');
    expect(repo.git(['-c', 'core.quotePath=false', 'ls-files', 'logs ñ/old.log'])).toBe('logs ñ/old.log');

    const check = await workspace.checkPath({ path: 'logs ñ/old.log' });
    expect(check).toMatchObject({ tracked: true, ignored: true, rule: { source: '.gitignore', line: 1, pattern: '*.log' } });
    expect((await workspace.checkPath({ path: 'src/app.js' })).ignored).toBe(false);
  });

  it('refuses to overwrite a file that changed on disk', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    const file = await workspace.repoFileRead({ kind: 'gitignore' });
    writeFileSync(path.join(repo.dir, '.gitignore'), 'edited elsewhere\n');
    await expect(workspace.repoFileWrite({ kind: 'gitignore', text: 'mine\n', hash: file.hash })).rejects.toThrow(/changed on disk/);
    expect(readFileSync(path.join(repo.dir, '.gitignore'), 'utf8')).toBe('edited elsewhere\n');
  });

  it('validates attributes and shows the attributes of a file', async () => {
    expect(validateAttributes('* text=auto\n*.sh text eol=lf\n# note\n[attr]bin -diff -text\n')).toEqual([]);
    expect(validateAttributes('!*.png binary\n*.txt\n*.sh eol=cr\n*.a te$t\n').map((problem) => problem.line)).toEqual([1, 2, 3, 4]);
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    const file = await workspace.repoFileRead({ kind: 'gitattributes' });
    await expect(workspace.repoFileWrite({ kind: 'gitattributes', text: '*.sh eol=cr\n', hash: file.hash })).rejects.toThrow(/Line 1/);
    await workspace.repoFileWrite({ kind: 'gitattributes', text: '*.sh text eol=lf\n', hash: file.hash });
    const check = await workspace.checkPath({ path: 'run me.sh' });
    expect(check.attributes).toEqual([
      { name: 'text', value: 'set' },
      { name: 'eol', value: 'lf' },
    ]);
  });
});
