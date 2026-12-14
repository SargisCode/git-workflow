import { afterEach, describe, expect, it } from 'vitest';
import { GitClient } from '../../src/git/git-client.js';
import { GitOperations } from '../../src/git/operations.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git } from '../helpers/repo.js';

afterEach(cleanupTemp);

const open = (repo) => Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));

describe('BranchService', () => {
  it('lists local and remote branches with tracking state', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.write('README.md', 'more\n');
    repo.git(['commit', '-qam', 'docs: more']);
    repo.git(['branch', 'feature/x']);
    const { local, remote: remotes } = await (await open(repo)).branches.list();
    expect(local.map((branch) => branch.name)).toEqual(['feature/x', 'main']);
    expect(local.find((branch) => branch.name === 'main')).toMatchObject({ current: true, upstream: 'origin/main', ahead: 1, behind: 0 });
    expect(remotes).toEqual([expect.objectContaining({ name: 'origin/main', remote: 'origin' })]);
  });

  it('creates, switches, renames and deletes branches safely', async () => {
    const repo = createRepo();
    const handle = await open(repo);
    await handle.branches.create('feature/a');
    expect(await handle.currentBranch()).toBe('feature/a');
    await handle.branches.create('other', { checkout: false });
    expect(await handle.currentBranch()).toBe('feature/a');
    await expect(handle.branches.create('bad name')).rejects.toThrow('not a valid branch name');
    await expect(handle.branches.create('-x')).rejects.toThrow('not a valid branch name');
    await expect(handle.branches.delete('feature/a')).rejects.toThrow('current branch');

    repo.write('README.md', 'only on feature\n');
    repo.git(['commit', '-qam', 'docs: feature only']);
    await handle.branches.switch('main');
    await expect(handle.branches.delete('feature/a')).rejects.toThrow('Could not delete');
    await handle.branches.rename('feature/a', 'feature/b');
    await handle.branches.delete('feature/b', { force: true });
    await handle.branches.delete('other');
    expect((await handle.branches.list()).local.map((branch) => branch.name)).toEqual(['main']);
  });

  it('checks out a remote branch as a tracking branch', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', 'origin', 'main:topic']);
    repo.git(['fetch', '-q', 'origin']);
    const handle = await open(repo);
    await handle.branches.switch('origin/topic');
    expect(await handle.currentBranch()).toBe('topic');
    expect(await handle.remotes.upstream()).toBe('origin/topic');
  });
});

describe('HistoryService', () => {
  it('pages through the log and shows a commit with its files and diff', async () => {
    const repo = createRepo();
    for (let i = 1; i <= 3; i += 1) {
      repo.write('backend/server.js', `v${i}\n`);
      repo.git(['commit', '-qam', `fix(backend): v${i}`]);
    }
    repo.git(['tag', 'v1']);
    const handle = await open(repo);
    const first = await handle.history.log({ limit: 2 });
    expect(first.commits.map((commit) => commit.subject)).toEqual(['fix(backend): v3', 'fix(backend): v2']);
    expect(first.more).toBe(true);
    expect(first.commits[0].refs).toEqual(expect.arrayContaining([{ kind: 'head', name: 'main' }, { kind: 'tag', name: 'v1' }]));
    const rest = await handle.history.log({ skip: 2, limit: 10 });
    expect(rest.commits.map((commit) => commit.subject)).toEqual(['fix(backend): v1', 'chore: initial commit']);
    expect(rest.more).toBe(false);

    const shown = await handle.history.show(first.commits[0].sha);
    expect(shown).toMatchObject({ message: 'fix(backend): v3', files: [{ status: 'M', path: 'backend/server.js', original: null }] });
    const root = await handle.history.show(rest.commits[1].sha);
    expect(root.files.length).toBeGreaterThan(3);
    expect((await handle.history.diff(first.commits[0].sha, 'backend/server.js')).text).toContain('+v3');
    await expect(handle.history.show('--all')).rejects.toThrow('Choose a commit');
  });

  it('returns an empty history before the first commit', async () => {
    const repo = createRepo({ commit: false });
    expect(await (await open(repo)).history.log()).toEqual({ commits: [], more: false });
  });
});

describe('StashService', () => {
  it('saves, lists, shows, applies, pops and drops stashes', async () => {
    const repo = createRepo();
    const handle = await open(repo);
    await expect(handle.stashes.save()).rejects.toThrow('no local changes');
    repo.write('backend/server.js', 'stashed\n');
    repo.write('backend/new.js', 'untracked\n');
    await handle.stashes.save({ message: 'work in progress', includeUntracked: true });
    expect(repo.exists('backend/new.js')).toBe(false);
    const [entry] = await handle.stashes.list();
    expect(entry).toMatchObject({ ref: 'stash@{0}', branch: 'main' });
    expect(entry.subject).toContain('work in progress');
    expect((await handle.stashes.diff('stash@{0}')).text).toContain('+stashed');

    await handle.stashes.apply('stash@{0}');
    expect(repo.read('backend/server.js')).toBe('stashed\n');
    repo.git(['checkout', '-q', '--', 'backend/server.js']);
    repo.remove('backend/new.js');
    await handle.stashes.pop('stash@{0}');
    expect(await handle.stashes.list()).toEqual([]);
    expect(repo.exists('backend/new.js')).toBe(true);

    repo.write('docs/guide.md', 'again\n');
    await handle.stashes.save();
    await handle.stashes.drop('stash@{0}');
    expect(await handle.stashes.list()).toEqual([]);
    await expect(handle.stashes.drop('HEAD')).rejects.toThrow('Choose a stash entry');
  });
});

describe('SyncService', () => {
  it('fetches and pulls, refusing a fast-forward over diverged history', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    const other = `${remote}-clone`;
    git(process.cwd(), ['clone', '-q', remote, other]);
    git(other, ['commit', '-q', '--allow-empty', '-m', 'chore: remote change']);
    git(other, ['push', '-q', 'origin', 'main']);

    const handle = await open(repo);
    await handle.sync.fetch();
    expect(await handle.remotes.aheadBehind()).toEqual({ ahead: 0, behind: 1 });
    await handle.sync.pull();
    expect(repo.lastMessage()).toBe('chore: remote change');

    git(other, ['commit', '-q', '--allow-empty', '-m', 'chore: remote again']);
    git(other, ['push', '-q', 'origin', 'main']);
    repo.git(['commit', '-q', '--allow-empty', '-m', 'chore: local change']);
    await handle.sync.fetch({ remote: 'origin' });
    await expect(handle.sync.pull()).rejects.toMatchObject({ hint: expect.stringContaining('rebase') });
    await handle.sync.pull({ mode: 'rebase' });
    expect(repo.git(['log', '--format=%s', '-2'])).toBe('chore: local change\nchore: remote again');
    await expect(handle.sync.fetch({ remote: 'nope' })).rejects.toThrow('Unknown remote');
  });
});

describe('HistoryService.publishedCommits', () => {
  function published() {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.git(['fetch', '-q', 'origin']);
    repo.git(['remote', 'set-head', 'origin', 'main']);
    const pushed = repo.head();
    repo.write('README.md', 'local only\n');
    repo.git(['commit', '-qam', 'docs: local only']);
    return { repo, pushed, local: repo.head() };
  }

  it('separates commits on a remote branch from local-only ones and names the remote branches', async () => {
    const { repo, pushed, local } = published();
    repo.git(['push', '-q', 'origin', `${pushed}:refs/heads/release/1.0`]);
    repo.git(['fetch', '-q', 'origin']);
    const result = await (await open(repo)).history.publishedCommits([local, pushed, pushed.toUpperCase()]);
    expect(result.unpublished).toEqual([local]);
    expect(result.published).toEqual([{ sha: pushed, remoteBranches: ['origin/main', 'origin/release/1.0'] }]);
  });

  it('treats every commit as unpublished without remotes and validates its input', async () => {
    const repo = createRepo();
    const handle = await open(repo);
    expect(await handle.history.publishedCommits([repo.head()])).toEqual({ published: [], unpublished: [repo.head()] });
    expect(await handle.history.publishedCommits([])).toEqual({ published: [], unpublished: [] });
    await expect(handle.history.publishedCommits(['HEAD'])).rejects.toThrow('full commit IDs');
    await expect(handle.history.publishedCommits('abc')).rejects.toThrow('full commit IDs');
  });

  it('feeds the pushed warning of the last commit', async () => {
    const { repo } = published();
    const handle = await open(repo);
    expect((await handle.history.publishedCommits([repo.head()])).unpublished).toHaveLength(1);
    repo.git(['push', '-q', 'origin', 'main']);
    expect((await new GitOperations(handle).lastCommit()).pushedTo).toEqual(['origin/main']);
  });
});
