import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const FILE = 'notes ñ/plan [v1].md';

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

function commits(repo, count, prefix = 'step') {
  for (let i = 1; i <= count; i += 1) {
    repo.write(FILE, `${prefix} ${i}\n`);
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', `${prefix} ${i}`]);
  }
}

describe('previewing what a risky action affects', () => {
  it('lists the commits a reset removes and, for a hard reset, the changes it loses', async () => {
    const repo = createRepo();
    const base = repo.git(['rev-parse', 'HEAD']);
    commits(repo, 3);
    repo.write(FILE, 'edited\n');
    repo.write('backend/server.js', 'staged\n');
    repo.git(['add', 'backend/server.js']);
    repo.write('scratch.txt', 'untracked\n');
    const workspace = await workspaceFor(repo);

    const mixed = await workspace.previewImpact({ action: 'reset', sha: base, mode: 'mixed' });
    expect(mixed.commits.map((commit) => commit.subject)).toEqual(['step 3', 'step 2', 'step 1']);
    expect(mixed.total).toBe(3);
    expect(mixed.lost).toEqual([]);

    const hard = await workspace.previewImpact({ action: 'reset', sha: base, mode: 'hard' });
    expect(hard.lost.map((entry) => entry.path).sort()).toEqual(['backend/server.js', FILE]);
    expect(hard.kept).toBe(1);
    expect(repo.git(['rev-parse', 'HEAD'])).not.toBe(base);
  });

  it('marks commits that are already pushed and previews a force push', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    commits(repo, 2, 'shared');
    const branch = repo.git(['branch', '--show-current']);
    repo.git(['push', '-q', '-u', 'origin', branch]);
    commits(repo, 1, 'local');
    const workspace = await workspaceFor(repo);
    const reset = await workspace.previewImpact({ action: 'reset', sha: 'HEAD~3', mode: 'soft' });
    expect(reset.commits.map((commit) => [commit.subject, commit.published])).toEqual([
      ['local 1', false],
      ['shared 2', true],
      ['shared 1', true],
    ]);

    repo.git(['reset', '-q', '--hard', 'HEAD~2']);
    const push = await workspace.previewImpact({ action: 'forcePush' });
    expect(push.upstream).toBe(`origin/${branch}`);
    expect(push.commits.map((commit) => commit.subject)).toEqual(['shared 2']);
    expect(push.added).toBe(0);
  });

  it('previews discarding: unstaged edits are lost, new files go to the Trash, staged edits stay', async () => {
    const repo = createRepo();
    commits(repo, 1);
    repo.write(FILE, 'unstaged\n');
    repo.write('backend/server.js', 'staged\n');
    repo.git(['add', 'backend/server.js']);
    repo.write('new file.txt', 'new\n');
    const workspace = await workspaceFor(repo);
    const preview = await workspace.previewImpact({ action: 'discard', paths: [FILE, 'backend/server.js', 'new file.txt'] });
    expect(preview.lost).toEqual([{ path: FILE, what: 'unstaged changes' }]);
    expect(preview.trashed).toEqual(['new file.txt']);
    expect(preview.keptStaged).toEqual(['backend/server.js']);
  });

  it('lists commits only a branch has before deleting it', async () => {
    const repo = createRepo();
    const main = repo.git(['branch', '--show-current']);
    repo.git(['switch', '-q', '-c', 'topic-ñ']);
    commits(repo, 2, 'topic');
    repo.git(['switch', '-q', main]);
    repo.git(['branch', 'merged-copy', main]);
    const workspace = await workspaceFor(repo);
    const topic = await workspace.previewImpact({ action: 'deleteBranch', name: 'topic-ñ' });
    expect(topic.commits.map((commit) => commit.subject)).toEqual(['topic 2', 'topic 1']);
    const merged = await workspace.previewImpact({ action: 'deleteBranch', name: 'merged-copy' });
    expect(merged.total).toBe(0);
    await expect(workspace.previewImpact({ action: 'deleteBranch', name: 'missing' })).rejects.toThrow(/no branch/);
  });

  it('lists the files in a stash before dropping it', async () => {
    const repo = createRepo();
    commits(repo, 1);
    repo.write(FILE, 'stashed\n');
    repo.write('extra new.txt', 'new\n');
    repo.git(['stash', 'push', '-q', '--include-untracked']);
    const workspace = await workspaceFor(repo);
    const preview = await workspace.previewImpact({ action: 'stashDrop', ref: 'stash@{0}' });
    expect(preview.lost).toEqual([
      { path: FILE, what: 'stashed changes' },
      { path: 'extra new.txt', what: 'stashed new file' },
    ]);
    await expect(workspace.previewImpact({ action: 'stashDrop', ref: 'HEAD' })).rejects.toThrow(/Choose a stash/);
  });

  it('refuses unknown actions and bad input', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    await expect(workspace.previewImpact({ action: 'rm -rf' })).rejects.toThrow(/Unknown action/);
    await expect(workspace.previewImpact({ action: 'reset', sha: '--all' })).rejects.toThrow(/Choose a commit/);
    await expect(workspace.previewImpact({ action: 'abortOperation' })).rejects.toThrow(/No merge/);
  });
});
