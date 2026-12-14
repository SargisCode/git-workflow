import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const FILE = 'docs ñ/notes [1].md';

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

function commit(repo, text) {
  repo.write(FILE, `${text}\n`);
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '-m', text]);
  return repo.git(['rev-parse', 'HEAD']);
}

describe('recovery center', () => {
  it('finds commits a reset left behind, listing only the newest of each lost line', async () => {
    const repo = createRepo();
    const base = repo.git(['rev-parse', 'HEAD']);
    commit(repo, 'lost one');
    const tip = commit(repo, 'lost two');
    repo.git(['reset', '-q', '--hard', base]);
    const workspace = await workspaceFor(repo);
    const found = await workspace.recoveryList();
    expect(found.commits.map((entry) => entry.sha)).toEqual([tip]);
    expect(found.commits[0].subject).toBe('lost two');
    expect(found.stashes).toEqual([]);
  });

  it('finds dropped stashes and puts them back in the stash list', async () => {
    const repo = createRepo();
    commit(repo, 'start');
    repo.write(FILE, 'work in progress\n');
    repo.write('new ñ.txt', 'untracked\n');
    repo.git(['stash', 'push', '-q', '--include-untracked', '-m', 'half done']);
    const stash = repo.git(['rev-parse', 'stash@{0}']);
    repo.git(['stash', 'drop', '-q']);
    const workspace = await workspaceFor(repo);
    const found = await workspace.recoveryList();
    expect(found.stashes.map((entry) => entry.sha)).toEqual([stash]);
    expect(found.commits).toEqual([]);

    await workspace.recoverStash({ sha: stash });
    expect(repo.git(['rev-parse', 'stash@{0}'])).toBe(stash);
    expect(repo.git(['stash', 'list'])).toContain('half done');
    expect((await workspace.recoveryList()).stashes).toEqual([]);
  });

  it('lists backup branches from history editing', async () => {
    const repo = createRepo();
    const head = commit(repo, 'kept');
    repo.git(['branch', 'main-backup-20261214-101500']);
    repo.git(['branch', 'not-a-backup']);
    const workspace = await workspaceFor(repo);
    const found = await workspace.recoveryList();
    expect(found.backups).toEqual([expect.objectContaining({ name: 'main-backup-20261214-101500', sha: head, subject: 'kept' })]);
  });

  it('refuses to restore something that is not a stash', async () => {
    const repo = createRepo();
    const head = commit(repo, 'plain');
    const workspace = await workspaceFor(repo);
    await expect(workspace.recoverStash({ sha: head })).rejects.toThrow(/not a stash/);
    await expect(workspace.recoverStash({ sha: 'HEAD' })).rejects.toThrow(/Choose a stash/);
  });
});
