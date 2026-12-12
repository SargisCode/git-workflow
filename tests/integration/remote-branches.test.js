import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(dir) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env });
}

function setUp() {
  const remote = createRemote();
  const repo = createRepo();
  repo.git(['remote', 'add', 'origin', remote]);
  repo.git(['push', '-q', '-u', 'origin', 'main']);
  const teammate = tempDir('gw-teammate-');
  git(teammate, ['clone', '-q', remote, '.']);
  return { repo, teammate };
}

describe('remote branches', () => {
  it('shows a branch someone else pushed after a background fetch, and reports it as new', async () => {
    const { repo, teammate } = setUp();
    const workspace = await workspaceFor(repo.dir);
    const before = await workspace.branchTree();
    expect(before.remote.map((branch) => branch.name)).toEqual(['origin/main']);
    git(teammate, ['switch', '-q', '-c', 'feature/from-teammate']);
    git(teammate, ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'feat: teammate work']);
    git(teammate, ['push', '-q', 'origin', 'feature/from-teammate']);
    const started = Date.now() - 1000;
    const result = await workspace.fetch({ background: true });
    expect(result).toMatchObject({ ok: true, added: ['origin/feature/from-teammate'], removed: [] });
    expect(result.lines[0].text).toMatch(/1 new remote branch/);
    expect(result.lastFetched).toBeGreaterThanOrEqual(started);
    const after = await workspace.branchTree();
    expect(after.remote.map((branch) => branch.name).sort()).toEqual(['origin/feature/from-teammate', 'origin/main']);
    expect(after.remoteNodes.find((node) => node.name === 'origin/feature/from-teammate')).toMatchObject({ parent: 'origin/main' });
    expect(after.lastFetched).toBeGreaterThanOrEqual(started);
    expect((await workspace.state()).repository.lastFetched).toBeGreaterThanOrEqual(started);
  });

  it('drops remote branches that were deleted on the remote', async () => {
    const { repo, teammate } = setUp();
    git(teammate, ['push', '-q', 'origin', 'main:old-branch']);
    const workspace = await workspaceFor(repo.dir);
    await workspace.fetch({ background: true });
    git(teammate, ['push', '-q', 'origin', '--delete', 'old-branch']);
    const result = await workspace.fetch({ background: true });
    expect(result).toMatchObject({ added: [], removed: ['origin/old-branch'] });
    expect((await workspace.branchTree()).remote.map((branch) => branch.name)).toEqual(['origin/main']);
  });

  it('creates a branch from a remote branch and switches to it, without an upstream unless asked', async () => {
    const { repo, teammate } = setUp();
    git(teammate, ['switch', '-q', '-c', 'release/2.0']);
    git(teammate, ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'chore: release prep']);
    git(teammate, ['push', '-q', 'origin', 'release/2.0']);
    const workspace = await workspaceFor(repo.dir);
    await workspace.fetch({ background: true });
    const result = await workspace.createBranch({ name: 'hotfix/login', from: 'origin/release/2.0' });
    expect(result.lines[0].text).toBe('Created "hotfix/login" from "origin/release/2.0" and switched to it.');
    expect(repo.git(['branch', '--show-current']).trim()).toBe('hotfix/login');
    expect(repo.git(['rev-parse', 'HEAD']).trim()).toBe(repo.git(['rev-parse', 'origin/release/2.0']).trim());
    expect(spawnSync('git', ['config', '--get', 'branch.hotfix/login.merge'], { cwd: repo.dir }).status).toBe(1);
    await workspace.createBranch({ name: 'release/2.0', from: 'origin/release/2.0', track: true });
    expect(repo.git(['rev-parse', '--abbrev-ref', 'release/2.0@{upstream}']).trim()).toBe('origin/release/2.0');
  });

  it('creates a branch from a local branch without switching, and refuses a name that exists', async () => {
    const { repo } = setUp();
    const workspace = await workspaceFor(repo.dir);
    await workspace.createBranch({ name: 'feature/a', from: 'main', checkout: false });
    expect(repo.git(['branch', '--show-current']).trim()).toBe('main');
    expect(repo.git(['branch', '--list', 'feature/a']).trim()).toBe('feature/a');
    await expect(workspace.createBranch({ name: 'feature/a', from: 'main' })).rejects.toThrow('A branch "feature/a" already exists.');
    await expect(workspace.createBranch({ name: 'bad name', from: 'main' })).rejects.toThrow(/not a valid branch name/);
  });
});
