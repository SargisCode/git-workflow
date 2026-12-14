import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopSession } from '../../desktop/session.js';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { parseWorktreeList } from '../../src/git/worktrees.js';
import { StagingDirectory, worktreeId } from '../../src/staging/directory.js';
import { cleanupTemp, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(dir, options = {}) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env, ...options });
}

function fakeTrash() {
  const bin = tempDir();
  const moved = [];
  return {
    moved,
    trash: async (full) => {
      moved.push(full);
      renameSync(full, path.join(bin, `${moved.length}-${path.basename(full)}`));
    },
  };
}

const place = (name) => path.join(tempDir(), name);

async function withWorktree(name = 'feature ñ') {
  const repo = createRepo();
  repo.git(['branch', 'feature/ñ']);
  const workspace = await workspaceFor(repo.dir);
  const folder = place(name);
  await workspace.createWorktree({ path: folder, mode: 'existing', branch: 'feature/ñ' });
  return { repo, workspace, folder };
}

describe('parseWorktreeList', () => {
  it('reads NUL and newline separated porcelain output', () => {
    const z = 'worktree /r/main\0HEAD abc\0branch refs/heads/main\0\0worktree /r/x y\0HEAD def\0detached\0locked moving disks\0prunable gitdir file points to non-existent location\0\0';
    const parsed = parseWorktreeList(z, '\0');
    expect(parsed[0]).toMatchObject({ path: path.resolve('/r/main'), branch: 'main', detached: false });
    expect(parsed[1]).toMatchObject({ path: path.resolve('/r/x y'), detached: true, locked: 'moving disks', prunable: 'gitdir file points to non-existent location' });
    expect(parseWorktreeList(z.replaceAll('\0', '\n'), '\n')).toEqual(parsed);
  });
});

describe('worktrees', () => {
  it('lists the main and linked worktrees and marks the open one', async () => {
    const { workspace, folder, repo } = await withWorktree();
    const { worktrees } = await workspace.worktrees();
    expect(worktrees).toHaveLength(2);
    expect(worktrees[0]).toMatchObject({ main: true, current: true, branch: 'main' });
    expect(worktrees[1]).toMatchObject({ main: false, current: false, branch: 'feature/ñ', exists: true });
    expect(worktrees[1].path).toBe(path.resolve(folder));
    const fromLinked = await (await workspaceFor(folder)).worktrees();
    expect(fromLinked.worktrees.find((entry) => entry.current).branch).toBe('feature/ñ');
    expect(repo.head()).toBe(worktrees[0].head);
  });

  it('creates worktrees on a new branch and detached', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    const fresh = place('new branch');
    await workspace.createWorktree({ path: fresh, mode: 'new', branch: 'feature/new', base: 'main' });
    expect(git(fresh, ['branch', '--show-current']).trim()).toBe('feature/new');
    const detached = place('détaché');
    const result = await workspace.createWorktree({ path: detached, mode: 'detached', base: repo.head() });
    expect(result.worktree).toMatchObject({ detached: true });
  });

  it('refuses a branch that is checked out elsewhere, existing folders and folders inside the repository', async () => {
    const { workspace, folder, repo } = await withWorktree();
    await expect(workspace.createWorktree({ path: place('again'), mode: 'existing', branch: 'feature/ñ' })).rejects.toThrow(`already checked out in ${path.resolve(folder)}`);
    await expect(workspace.createWorktree({ path: place('main'), mode: 'existing', branch: 'main' })).rejects.toThrow(/already checked out/);
    const full = place('full');
    mkdirSync(full);
    writeFileSync(path.join(full, 'x'), 'x');
    await expect(workspace.createWorktree({ path: full, mode: 'new', branch: 'b', base: 'main' })).rejects.toThrow(/not an empty folder/);
    await expect(workspace.createWorktree({ path: path.join(repo.dir, 'inner'), mode: 'new', branch: 'b', base: 'main' })).rejects.toThrow(/outside this repository/);
    await expect(workspace.createWorktree({ path: place('x'), mode: 'new', branch: '-x', base: 'main' })).rejects.toThrow(/not a valid branch name/);
    await expect(workspace.createWorktree({ path: place('x'), mode: 'detached', base: '--output=x' })).rejects.toThrow(/Choose what the worktree starts from/);
    await expect(workspace.createWorktree({ path: place('x'), mode: 'new', branch: 'main', base: 'main' })).rejects.toThrow(/already exists/);
  });

  it('never removes the main worktree or the one that is open', async () => {
    const { workspace, folder, repo } = await withWorktree();
    await expect(workspace.worktreeRemovePreview({ path: repo.dir })).rejects.toThrow(/main worktree cannot be removed/);
    const linked = await workspaceFor(folder);
    await expect(linked.worktreeRemovePreview({ path: folder })).rejects.toThrow(/the worktree you have open/);
    await expect(workspace.worktreeRemovePreview({ path: place('elsewhere') })).rejects.toThrow(/not a worktree of this repository/);
  });

  it('removes a clean worktree', async () => {
    const { workspace, folder } = await withWorktree();
    const preview = await workspace.worktreeRemovePreview({ path: folder });
    expect(preview).toMatchObject({ total: 0, ignored: 0, changes: [] });
    await workspace.removeWorktree({ path: folder, method: 'remove', fingerprint: preview.fingerprint });
    expect(existsSync(folder)).toBe(false);
    expect((await workspace.worktrees()).worktrees).toHaveLength(1);
  });

  it('shows uncommitted changes and refuses a plain removal of a dirty worktree', async () => {
    const { workspace, folder } = await withWorktree();
    writeFileSync(path.join(folder, 'README.md'), 'edited\n');
    writeFileSync(path.join(folder, 'new ñ.txt'), 'new\n');
    const preview = await workspace.worktreeRemovePreview({ path: folder });
    expect(preview.total).toBe(2);
    expect(preview.changes.map((change) => [change.code, change.path])).toEqual(expect.arrayContaining([[' M', 'README.md'], ['??', 'new ñ.txt']]));
    await expect(workspace.removeWorktree({ path: folder, method: 'remove', fingerprint: preview.fingerprint })).rejects.toThrow(/uncommitted changes/);
    expect(readFileSync(path.join(folder, 'new ñ.txt'), 'utf8')).toBe('new\n');
  });

  it('refuses when the worktree changed after the preview', async () => {
    const { workspace, folder } = await withWorktree();
    const preview = await workspace.worktreeRemovePreview({ path: folder });
    writeFileSync(path.join(folder, 'late.txt'), 'late\n');
    await expect(workspace.removeWorktree({ path: folder, method: 'force', fingerprint: preview.fingerprint })).rejects.toThrow(/changed since it was shown/);
    expect(existsSync(path.join(folder, 'late.txt'))).toBe(true);
  });

  it('backs up changes in a stash before removing', async () => {
    const { workspace, folder, repo } = await withWorktree();
    writeFileSync(path.join(folder, 'README.md'), 'edited\n');
    writeFileSync(path.join(folder, 'new ñ.txt'), 'new\n');
    const preview = await workspace.worktreeRemovePreview({ path: folder });
    const result = await workspace.removeWorktree({ path: folder, method: 'stash', fingerprint: preview.fingerprint });
    expect(result.stash).toContain('backup of worktree');
    expect(existsSync(folder)).toBe(false);
    expect(repo.git(['stash', 'list'])).toContain('backup of worktree');
    expect(repo.git(['-c', 'core.quotePath=false', 'show', '--name-only', '--format=', 'stash@{0}^3'])).toContain('new ñ.txt');
  });

  it('moves the folder to the Trash, keeping ignored and untracked files', async () => {
    const { folder, repo } = await withWorktree();
    writeFileSync(path.join(folder, '.gitignore'), '*.log\n');
    writeFileSync(path.join(folder, 'debug.log'), 'log\n');
    const { trash, moved } = fakeTrash();
    const main = await workspaceFor(repo.dir, { trash });
    const preview = await main.worktreeRemovePreview({ path: folder });
    expect(preview.ignored).toBe(1);
    expect(preview.trash).toBe(true);
    await main.removeWorktree({ path: folder, method: 'trash', fingerprint: preview.fingerprint });
    expect(moved).toEqual([path.resolve(folder)]);
    expect((await main.worktrees()).worktrees).toHaveLength(1);
  });

  it('forces removal only through the force method', async () => {
    const { workspace, folder } = await withWorktree();
    writeFileSync(path.join(folder, 'scratch.txt'), 'scratch\n');
    const preview = await workspace.worktreeRemovePreview({ path: folder });
    await workspace.removeWorktree({ path: folder, method: 'force', fingerprint: preview.fingerprint });
    expect(existsSync(folder)).toBe(false);
  });

  it('refuses locked worktrees', async () => {
    const { workspace, folder, repo } = await withWorktree();
    repo.git(['worktree', 'lock', '--reason', 'on a USB drive', folder]);
    await expect(workspace.worktreeRemovePreview({ path: folder })).rejects.toThrow(/locked: on a USB drive/);
  });

  it('discards the isolated staging state of a removed worktree', async () => {
    const { workspace, folder, repo } = await withWorktree();
    const opened = await Repository.open(new GitClient({ cwd: folder, env: process.env }));
    const staging = new StagingDirectory(path.join(StagingDirectory.baseFor(opened), worktreeId(opened.commonDir, opened.root)));
    staging.ensure(opened.root);
    writeFileSync(path.join(staging.path, 'frontend.index'), '');
    const preview = await workspace.worktreeRemovePreview({ path: folder });
    expect(preview.staging).toEqual(['frontend']);
    const result = await workspace.removeWorktree({ path: folder, method: 'remove', fingerprint: preview.fingerprint });
    expect(result.staging).toEqual(['frontend']);
    expect(existsSync(staging.path)).toBe(false);
    expect(repo.dir).toBeTruthy();
  });

  it('previews and prunes worktrees whose folder is gone', async () => {
    const { workspace, folder } = await withWorktree();
    renameSync(folder, place('moved away'));
    const { worktrees } = await workspace.worktrees();
    expect(worktrees[1]).toMatchObject({ exists: false });
    expect(worktrees[1].prunable).toBeTruthy();
    expect((await workspace.worktreePrunePreview()).stale).toHaveLength(1);
    expect((await workspace.worktrees()).worktrees).toHaveLength(2);
    await workspace.pruneWorktrees();
    expect((await workspace.worktrees()).worktrees).toHaveLength(1);
  });

  it('runs removal as a destructive engine operation', async () => {
    const { folder, repo } = await withWorktree();
    const session = new DesktopSession({ env: process.env, dataDir: tempDir() });
    await session.open(repo.dir);
    const preview = await session.call('worktreeRemovePreview', { path: folder });
    await session.call('removeWorktree', { path: folder, method: 'remove', fingerprint: preview.fingerprint });
    expect(session.operations.history()[0]).toMatchObject({ type: 'removeWorktree', status: 'succeeded' });
  });
});
