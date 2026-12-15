import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(dir, options = {}) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env, ...options });
}

function commitFile(repo, file, text, message) {
  writeFileSync(path.join(repo.dir, file), text);
  repo.git(['add', '--', file]);
  repo.git(['commit', '-q', '-m', message]);
  return repo.git(['rev-parse', 'HEAD']).trim();
}

const subjects = (repo, count = 5) => repo.git(['log', `-${count}`, '--format=%s']).trim().split('\n');

describe('merge, rebase, cherry-pick and revert', () => {
  it('fast-forwards, merges, and reports conflicts instead of failing', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '-c', 'feature']);
    commitFile(repo, 'feature.txt', 'feature\n', 'feat: feature work');
    repo.git(['switch', '-q', 'main']);
    const workspace = await workspaceFor(repo.dir);

    const fast = await workspace.merge({ ref: 'feature' });
    expect(fast.lines[0].text).toBe('Fast-forwarded to "feature".');
    expect((await workspace.merge({ ref: 'feature' })).lines[0].text).toMatch(/Already up to date/);

    repo.git(['switch', '-q', '-c', 'side', 'HEAD~1']);
    commitFile(repo, 'side.txt', 'side\n', 'feat: side work');
    repo.git(['switch', '-q', 'main']);
    const merged = await workspace.merge({ ref: 'side', noFastForward: true });
    expect(merged.lines[0].text).toBe('Merged "side" into "main".');
    expect(repo.git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ')).toHaveLength(3);

    repo.git(['switch', '-q', '-c', 'clash']);
    commitFile(repo, 'shared.txt', 'theirs\n', 'feat: their line');
    repo.git(['switch', '-q', 'main']);
    commitFile(repo, 'shared.txt', 'ours\n', 'feat: our line');
    const conflicted = await workspace.merge({ ref: 'clash' });
    expect(conflicted).toMatchObject({ ok: false, conflicts: { operation: 'merge' } });
    expect(conflicted.conflicts.files.map((file) => file.path)).toEqual(['shared.txt']);
    await expect(workspace.rebase({ onto: 'feature' })).rejects.toThrow('A merge is in progress.');
    await workspace.abortOperation();
  });

  it('rebases onto another branch and copies or undoes single commits', async () => {
    const repo = createRepo();
    const base = repo.git(['rev-parse', 'HEAD']).trim();
    commitFile(repo, 'main.txt', 'main\n', 'feat: main moves on');
    repo.git(['switch', '-q', '-c', 'topic', base]);
    const topic = commitFile(repo, 'topic.txt', 'topic\n', 'feat: topic work');
    const workspace = await workspaceFor(repo.dir);

    const rebased = await workspace.rebase({ onto: 'main' });
    expect(rebased).toMatchObject({ ok: true, rewritten: true });
    expect(subjects(repo, 3)).toEqual(['feat: topic work', 'feat: main moves on', 'chore: initial commit']);

    repo.git(['switch', '-q', 'main']);
    await workspace.cherryPick({ sha: topic });
    expect(subjects(repo, 1)).toEqual(['feat: topic work']);
    expect(readFileSync(path.join(repo.dir, 'topic.txt'), 'utf8')).toBe('topic\n');

    await workspace.revert({ sha: 'HEAD' });
    expect(subjects(repo, 1)[0]).toMatch(/^Revert "feat: topic work"/);
    expect(existsSync(path.join(repo.dir, 'topic.txt'))).toBe(false);
  });
});

describe('pulling from another branch', () => {
  function cloneOf(remote) {
    const dir = tempDir('gw-clone-');
    git(dir, ['clone', '-q', remote, '.']);
    git(dir, ['config', 'user.name', 'Other']);
    git(dir, ['config', 'user.email', 'other@example.com']);
    return { dir, git: (args) => git(dir, args) };
  }

  function setUp() {
    const remote = createRemote();
    const repo = createRepo();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.git(['switch', '-q', '-c', 'feature']);
    commitFile(repo, 'feature.txt', 'feature\n', 'feat: feature work');
    const other = cloneOf(remote);
    commitFile(other, 'main.txt', 'main\n', 'feat: main moves on');
    other.git(['push', '-q', 'origin', 'main']);
    return { repo, other };
  }

  it('fetches a remote branch first and merges it into the current branch', async () => {
    const { repo } = setUp();
    const workspace = await workspaceFor(repo.dir);
    expect(repo.git(['rev-parse', 'origin/main']).trim()).toBe(repo.git(['rev-parse', 'main']).trim());

    const result = await workspace.pullFrom({ branch: 'origin/main', mode: 'merge' });
    expect(result).toMatchObject({ ok: true, fetched: 'origin' });
    expect(result.lines[0].text).toBe('Fetched the latest "origin/main" from origin.');
    expect(result.lines[1].text).toBe('Merged "origin/main" into "feature".');
    expect(repo.git(['branch', '--show-current']).trim()).toBe('feature');
    expect(readFileSync(path.join(repo.dir, 'main.txt'), 'utf8')).toBe('main\n');
    expect(repo.git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ')).toHaveLength(3);
    expect((await workspace.pullFrom({ branch: 'origin/main' })).lines[1].text).toMatch(/Already up to date/);
  });

  it('rebases onto a fetched remote branch and stops on conflicts', async () => {
    const { repo, other } = setUp();
    const workspace = await workspaceFor(repo.dir);

    const rebased = await workspace.pullFrom({ branch: 'origin/main', mode: 'rebase' });
    expect(rebased).toMatchObject({ ok: true, rewritten: true, fetched: 'origin' });
    expect(subjects(repo, 3)).toEqual(['feat: feature work', 'feat: main moves on', 'chore: initial commit']);

    commitFile(other, 'feature.txt', 'theirs\n', 'feat: clash on main');
    other.git(['push', '-q', 'origin', 'main']);
    const conflicted = await workspace.pullFrom({ branch: 'origin/main', mode: 'rebase' });
    expect(conflicted).toMatchObject({ ok: false, fetched: 'origin', conflicts: { operation: 'rebase' } });
    await workspace.abortOperation();
    expect(subjects(repo, 1)).toEqual(['feat: feature work']);
  });

  it('uses a local branch as it is and refuses bad requests', async () => {
    const { repo } = setUp();
    const workspace = await workspaceFor(repo.dir);

    const result = await workspace.pullFrom({ branch: 'main', mode: 'merge' });
    expect(result).toMatchObject({ ok: true, fetched: null });
    expect(result.lines[0].text).toMatch(/Already up to date/);
    expect(existsSync(path.join(repo.dir, 'main.txt'))).toBe(false);

    await expect(workspace.pullFrom({ branch: 'feature' })).rejects.toThrow('"feature" is the branch you are on.');
    await expect(workspace.pullFrom({ branch: 'origin/nope' })).rejects.toThrow('There is no branch "origin/nope".');
    await expect(workspace.pullFrom({ branch: '--upload-pack=x' })).rejects.toThrow('Choose a branch to pull from.');
    await expect(workspace.pullFrom({ branch: 'main', mode: 'squash' })).rejects.toThrow('Choose merge or rebase.');
  });
});

describe('undoing work', () => {
  it('undoes the last commit keeping its changes staged, and says where it was pushed', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    const sha = commitFile(repo, 'a.txt', 'a\n', 'feat: add a');
    const workspace = await workspaceFor(repo.dir);

    expect(await workspace.lastCommit()).toMatchObject({ sha, subject: 'feat: add a', pushedTo: [] });
    const undone = await workspace.undoLastCommit({ sha });
    expect(undone.lines[0].text).toBe('Undid “feat: add a”. Its changes are staged, ready to commit again.');
    expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('a.txt');
    expect((await workspace.lastCommit()).pushedTo).toEqual(['origin/main']);
    await expect(workspace.undoLastCommit({ sha })).rejects.toThrow('The last commit changed in the meantime.');
  });

  it('amends the message and staged files of the last commit', async () => {
    const repo = createRepo();
    commitFile(repo, 'a.txt', 'a\n', 'feat: add a');
    writeFileSync(path.join(repo.dir, 'b.txt'), 'b\n');
    repo.git(['add', 'b.txt']);
    const workspace = await workspaceFor(repo.dir);
    await workspace.amend({ message: 'feat: add a and b\n\nBoth files at once.' });
    expect(repo.git(['log', '-1', '--format=%B']).trim()).toBe('feat: add a and b\n\nBoth files at once.');
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD']).trim().split('\n').sort()).toEqual(['a.txt', 'b.txt']);
    expect(subjects(repo, 2)).toEqual(['feat: add a and b', 'chore: initial commit']);
  });

  it('resets soft, mixed and hard', async () => {
    const repo = createRepo();
    const base = repo.git(['rev-parse', 'HEAD']).trim();
    commitFile(repo, 'a.txt', 'a\n', 'feat: add a');
    const workspace = await workspaceFor(repo.dir);
    const tip = repo.git(['rev-parse', 'HEAD']).trim();

    await workspace.reset({ sha: base, mode: 'soft' });
    expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('a.txt');
    repo.git(['reset', '-q', '--hard', tip]);

    await workspace.reset({ sha: base, mode: 'mixed' });
    expect(repo.git(['status', '--porcelain']).trim()).toBe('?? a.txt');
    repo.git(['reset', '-q', '--hard', tip]);

    const hard = await workspace.reset({ sha: base, mode: 'hard' });
    expect(hard.lines[0].text).toMatch(/matches it exactly/);
    expect(existsSync(path.join(repo.dir, 'a.txt'))).toBe(false);
    await expect(workspace.reset({ sha: base, mode: 'keep' })).rejects.toThrow('Choose soft, mixed or hard.');
  });

  it('discards unstaged edits, keeps staged ones, and hands new files to the trash', async () => {
    const repo = createRepo();
    commitFile(repo, 'a.txt', 'one\n', 'feat: add a');
    writeFileSync(path.join(repo.dir, 'a.txt'), 'two\n');
    repo.git(['add', 'a.txt']);
    writeFileSync(path.join(repo.dir, 'a.txt'), 'three\n');
    writeFileSync(path.join(repo.dir, 'new.txt'), 'new\n');
    const trashed = [];
    const workspace = await workspaceFor(repo.dir, { trash: async (file) => trashed.push(file) });

    const result = await workspace.discard({ paths: ['a.txt', 'new.txt'] });
    expect(result).toMatchObject({ tracked: ['a.txt'], untracked: ['new.txt'], trashed: true });
    expect(result.lines[0].text).toBe('Discarded the changes in 2 files. New files were moved to the Trash.');
    expect(readFileSync(path.join(repo.dir, 'a.txt'), 'utf8')).toBe('two\n');
    expect(trashed).toHaveLength(1);
    expect(path.basename(trashed[0])).toBe('new.txt');
    expect(path.isAbsolute(trashed[0])).toBe(true);
    await expect(workspace.discard({ paths: ['../outside.txt'] })).rejects.toThrow('relative to the repository root');
  });
});

describe('remote branches, force push, tags and remotes', () => {
  it('force-pushes with a lease and refuses when the remote moved since the last fetch', async () => {
    const remote = createRemote();
    const repo = createRepo();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    commitFile(repo, 'a.txt', 'a\n', 'feat: add a');
    repo.git(['push', '-q']);
    repo.git(['commit', '-q', '--amend', '-m', 'feat: add a (reworded)']);
    const workspace = await workspaceFor(repo.dir);

    expect((await workspace.forcePush()).lines[0].text).toBe('Force-pushed "main" to origin.');
    expect(git(remote, ['log', '-1', '--format=%s', 'main']).trim()).toBe('feat: add a (reworded)');

    const other = tempDir('gw-other-');
    git(other, ['clone', '-q', remote, '.']);
    git(other, ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'feat: their work']);
    git(other, ['push', '-q']);
    repo.git(['commit', '-q', '--amend', '-m', 'feat: add a (again)']);
    await expect(workspace.forcePush()).rejects.toThrow(/Force push failed/);
    expect(git(remote, ['log', '-1', '--format=%s', 'main']).trim()).toBe('feat: their work');
  });

  it('deletes a branch on the remote but never its default branch', async () => {
    const remote = createRemote();
    const repo = createRepo();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main', 'main:old']);
    repo.git(['remote', 'set-head', 'origin', 'main']);
    const workspace = await workspaceFor(repo.dir);
    expect((await workspace.deleteRemoteBranch({ name: 'origin/old' })).lines[0].text).toBe('Deleted "old" on origin.');
    expect(git(remote, ['branch', '--list', 'old']).trim()).toBe('');
    await expect(workspace.deleteRemoteBranch({ name: 'origin/main' })).rejects.toThrow("remote's default branch");
  });

  it('creates, lists, pushes and deletes tags', async () => {
    const remote = createRemote();
    const repo = createRepo();
    repo.git(['remote', 'add', 'origin', remote]);
    const workspace = await workspaceFor(repo.dir);
    await workspace.createTag({ name: 'v1.0.0', message: 'First release' });
    await workspace.createTag({ name: 'light' });
    const { tags, remotes } = await workspace.tags();
    expect(remotes).toEqual(['origin']);
    expect(tags.map((tag) => [tag.name, tag.annotated, tag.message, tag.subject]).sort()).toEqual([
      ['light', false, '', 'chore: initial commit'],
      ['v1.0.0', true, 'First release', 'chore: initial commit'],
    ]);
    expect(tags[0].sha).toBe(repo.git(['rev-parse', '--short', 'HEAD']).trim());
    await expect(workspace.createTag({ name: 'v1.0.0' })).rejects.toThrow('already exists');
    await expect(workspace.createTag({ name: 'bad..name' })).rejects.toThrow('not a valid tag name');

    await workspace.pushTag({ name: 'v1.0.0', remote: 'origin' });
    expect(git(remote, ['tag']).trim()).toBe('v1.0.0');
    await workspace.deleteRemoteTag({ name: 'v1.0.0', remote: 'origin' });
    expect(git(remote, ['tag']).trim()).toBe('');
    await workspace.deleteTag({ name: 'light' });
    expect(repo.git(['tag']).trim()).toBe('v1.0.0');
  });

  it('adds, renames, re-points and removes remotes, hiding credentials', async () => {
    const remote = createRemote();
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    await workspace.addRemote({ name: 'origin', url: remote });
    await workspace.addRemote({ name: 'mirror', url: 'https://github.com/example/mirror.git' });
    expect(await workspace.remotes()).toEqual([
      { name: 'mirror', fetchUrl: 'https://github.com/example/mirror.git', pushUrl: null },
      { name: 'origin', fetchUrl: remote, pushUrl: null },
    ]);
    await expect(workspace.addRemote({ name: 'bad', url: 'https://user:secret@example.com/r.git' })).rejects.toThrow();
    await expect(workspace.addRemote({ name: 'helper', url: 'ext::sh -c touch% /tmp/x' })).rejects.toThrow();
    await expect(workspace.addRemote({ name: 'origin', url: remote })).rejects.toThrow('already exists');
    await workspace.renameRemote({ from: 'mirror', to: 'backup' });
    await workspace.setRemoteUrl({ name: 'backup', url: 'git@github.com:example/backup.git' });
    expect((await workspace.remotes()).find((entry) => entry.name === 'backup').fetchUrl).toBe('git@github.com:example/backup.git');
    await workspace.removeRemote({ name: 'backup' });
    expect((await workspace.remotes()).map((entry) => entry.name)).toEqual(['origin']);
  });
});

describe('creating a repository', () => {
  it('initializes a folder on main and refuses folders already under Git', async () => {
    const { initRepository } = await import('../../src/app/init.js');
    const dir = tempDir('gw-init-');
    await initRepository({ dir, env: process.env });
    expect(git(dir, ['symbolic-ref', '--short', 'HEAD']).trim()).toBe('main');
    await expect(initRepository({ dir, env: process.env })).rejects.toThrow('already a Git repository');
    const nested = path.join(dir, 'packages');
    (await import('node:fs')).mkdirSync(nested);
    await expect(initRepository({ dir: nested, env: process.env })).rejects.toThrow('inside the repository');
    await expect(initRepository({ dir: 'relative/path', env: process.env })).rejects.toThrow('Choose a folder');
  });
});

describe('history of another branch', () => {
  it('marks which commits are already on the current branch', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '-c', 'other']);
    const own = commitFile(repo, 'o.txt', 'o\n', 'feat: only on other');
    repo.git(['switch', '-q', 'main']);
    const workspace = await workspaceFor(repo.dir);
    const { commits } = await workspace.log({ ref: 'other' });
    expect(commits.map((commit) => [commit.subject, commit.onCurrent])).toEqual([
      ['feat: only on other', false],
      ['chore: initial commit', true],
    ]);
    expect(commits[0].sha).toBe(own);
    expect((await workspace.log({})).commits[0].onCurrent).toBeUndefined();
  });
});
