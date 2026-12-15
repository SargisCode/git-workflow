import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(dir) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return { repo, workspace: new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env }) };
}

const state = (repo) => ({
  status: repo.git(['status', '--porcelain=v1', '--untracked-files=all']),
  index: repo.git(['ls-files', '-s']),
  stash: repo.git(['stash', 'list']),
  head: repo.git(['rev-parse', 'HEAD']),
  branches: repo.git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags']),
});

const write = (repo, file, text) => writeFileSync(path.join(repo.dir, file), text);
const read = (repo, file) => readFileSync(path.join(repo.dir, file), 'utf8');

describe('uncommitted work snapshots', () => {
  it('stays off until turned on, then saves work without changing anything', async () => {
    const repo = createRepo();
    write(repo, 'frontend/app.js', 'export const app = 2;\n');
    write(repo, 'notes.txt', 'untracked notes\n');
    write(repo, '.gitignore', 'secret.env\n');
    write(repo, 'secret.env', 'TOKEN=1\n');
    repo.git(['add', '--', '.gitignore']);
    const { workspace } = await workspaceFor(repo.dir);

    expect((await workspace.snapshotCreate({ reason: 'autosave' })).why).toBe('off');
    expect(repo.git(['for-each-ref', 'refs/git-workflow'])).toBe('');
    await workspace.snapshotSettings({ enabled: true });
    expect(repo.git(['config', '--local', '--get', 'git-workflow.snapshots']).trim()).toBe('true');

    const before = state(repo);
    const created = await workspace.snapshotCreate({ reason: 'autosave' });
    expect(created.created).toBe(true);
    expect(state(repo)).toEqual(before);

    const { snapshots } = await workspace.snapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ reason: 'autosave', branch: 'main', label: 'Saved automatically' });
    const details = await workspace.snapshotDetails({ sha: snapshots[0].sha });
    expect(details.files.map((file) => file.path).sort()).toEqual(['.gitignore', 'frontend/app.js', 'notes.txt']);
    expect(details.differsFromNow).toEqual([]);
    expect((await workspace.snapshotDiff({ sha: snapshots[0].sha, path: 'frontend/app.js' })).text).toContain('+export const app = 2;');

    expect((await workspace.snapshotCreate({ reason: 'autosave' })).why).toBe('unchanged');
    write(repo, 'notes.txt', 'more notes\n');
    expect((await workspace.snapshotCreate({ reason: 'autosave' })).created).toBe(true);
    expect((await workspace.snapshots()).snapshots).toHaveLength(2);
  });

  it('brings work back after a hard reset and a discard', async () => {
    const repo = createRepo();
    const { workspace } = await workspaceFor(repo.dir);
    await workspace.snapshotSettings({ enabled: true });
    write(repo, 'frontend/app.js', 'export const app = 42;\n');
    write(repo, 'draft.md', 'my draft\n');

    await workspace.reset({ sha: repo.git(['rev-parse', 'HEAD']).trim(), mode: 'hard' });
    expect(read(repo, 'frontend/app.js')).toBe('export const app = 1;\n');
    const [snapshot] = (await workspace.snapshots()).snapshots;
    expect(snapshot).toMatchObject({ reason: 'reset', label: 'Before a reset' });

    const details = await workspace.snapshotDetails({ sha: snapshot.sha });
    expect(details.differsFromNow).toEqual(['frontend/app.js']);
    const paths = details.files.map((file) => file.path);
    await workspace.restore({ sha: snapshot.sha, paths, target: 'worktree', acknowledged: paths });
    expect(read(repo, 'frontend/app.js')).toBe('export const app = 42;\n');
    expect(read(repo, 'draft.md')).toBe('my draft\n');

    await workspace.discard({ paths: ['frontend/app.js'] });
    expect(read(repo, 'frontend/app.js')).toBe('export const app = 1;\n');
    const latest = (await workspace.snapshots()).snapshots[0];
    expect(latest.reason).toBe('discard');
    await workspace.restore({ sha: latest.sha, paths: ['frontend/app.js'], target: 'worktree', acknowledged: [] });
    expect(read(repo, 'frontend/app.js')).toBe('export const app = 42;\n');
  });

  it('sees a same-size edit made in the same instant as the last index write', async () => {
    const repo = createRepo();
    const { workspace } = await workspaceFor(repo.dir);
    await workspace.snapshotSettings({ enabled: true });
    const file = path.join(repo.dir, 'frontend', 'app.js');
    const before = readFileSync(file, 'utf8');
    writeFileSync(file, before.replace('1', '9'));
    const index = statSync(path.join(repo.dir, '.git', 'index'));
    utimesSync(file, index.atime, index.mtime);

    await workspace.snapshotCreate({ reason: 'manual' });
    const [snapshot] = (await workspace.snapshots()).snapshots;
    expect(repo.git(['show', `${snapshot.sha}:frontend/app.js`])).toBe('export const app = 9;');
  });

  it('keeps staged and unstaged versions apart, and skips very large untracked files', async () => {
    const repo = createRepo();
    const { repo: opened, workspace } = await workspaceFor(repo.dir);
    await workspace.snapshotSettings({ enabled: true });
    write(repo, 'frontend/app.js', 'staged\n');
    repo.git(['add', '--', 'frontend/app.js']);
    write(repo, 'frontend/app.js', 'working\n');
    const big = Buffer.alloc(51 * 1024 * 1024, 1);
    writeFileSync(path.join(repo.dir, 'huge.bin'), big);

    await workspace.snapshotCreate({ reason: 'manual' });
    const [snapshot] = (await opened.snapshots.list()).snapshots;
    expect(snapshot.skipped).toBe(1);
    expect(repo.git(['show', `${snapshot.sha}:frontend/app.js`])).toBe('working');
    expect(repo.git(['show', `${snapshot.indexCommit}:frontend/app.js`])).toBe('staged');
    expect(repo.git(['ls-tree', '--name-only', snapshot.sha])).not.toContain('huge.bin');
  });

  it('prunes and deletes only its own refs, and a normal push never sends them', async () => {
    const remote = createRemote();
    const repo = createRepo();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.git(['tag', 'v1.0.0']);
    const { repo: opened, workspace } = await workspaceFor(repo.dir);
    await workspace.snapshotSettings({ enabled: true, days: 7 });
    write(repo, 'frontend/app.js', 'one\n');
    await workspace.snapshotCreate({ reason: 'manual' });
    write(repo, 'frontend/app.js', 'two\n');
    await workspace.snapshotCreate({ reason: 'manual' });

    repo.git(['push', '-q', 'origin', 'main']);
    repo.git(['push', '-q', '--tags', 'origin']);
    expect(git(remote, ['for-each-ref', 'refs/git-workflow'])).toBe('');

    const old = (await opened.snapshots.list()).snapshots[1];
    repo.git(['update-ref', 'refs/git-workflow/snapshots/1000000000000', old.sha]);
    expect((await opened.snapshots.prune()).removed).toBe(1);
    expect((await workspace.snapshots()).snapshots).toHaveLength(2);

    expect((await workspace.snapshotRemove({ all: true })).removed).toBe(2);
    expect(repo.git(['for-each-ref', 'refs/git-workflow'])).toBe('');
    expect(repo.git(['tag'])).toContain('v1.0.0');
    expect(repo.git(['branch', '--list', 'main'])).toContain('main');
  });

  it('refuses bad requests', async () => {
    const repo = createRepo();
    const { workspace } = await workspaceFor(repo.dir);
    await expect(workspace.snapshotDetails({ sha: 'HEAD' })).rejects.toThrow('Choose a snapshot.');
    await expect(workspace.snapshotDetails({ sha: repo.git(['rev-parse', 'HEAD']).trim() })).rejects.toThrow('That snapshot no longer exists.');
    await expect(workspace.snapshotCreate({ reason: 'discard' })).rejects.toThrow('Snapshots can only be taken by you or automatically.');
    await expect(workspace.snapshotSettings({ enabled: 'yes' })).rejects.toThrow('Say whether snapshots are on or off.');
    await expect(workspace.snapshotSettings({ enabled: true, days: 0 })).rejects.toThrow('Keep snapshots for 1 to 365 days.');
    expect(existsSync(path.join(repo.dir, '.git', 'refs', 'git-workflow'))).toBe(false);
  });
});
