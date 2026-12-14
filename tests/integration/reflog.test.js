import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopSession } from '../../desktop/session.js';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { parseReflogSubject } from '../../src/git/reflog.js';
import { Repository } from '../../src/git/repository.js';
import { StaleStateError } from '../../src/utils/errors.js';
import { cleanupTemp, createRemote, createRepo, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(dir) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env });
}

function commitFile(repo, file, text, message) {
  writeFileSync(path.join(repo.dir, file), text);
  repo.git(['add', '--', file]);
  repo.git(['commit', '-q', '-m', message]);
  return repo.head();
}

function lostCommits() {
  const repo = createRepo();
  const base = repo.head();
  const first = commitFile(repo, 'docs/one.md', 'one\n', 'docs: one');
  const second = commitFile(repo, 'docs/two.md', 'two\n', 'docs: two');
  repo.git(['reset', '-q', '--hard', base]);
  return { repo, base, first, second };
}

describe('parseReflogSubject', () => {
  it('splits the action from its message', () => {
    expect(parseReflogSubject('checkout: moving from main to feature/x')).toEqual({ action: 'checkout', message: 'moving from main to feature/x' });
    expect(parseReflogSubject('commit (amend): fix: typo: really')).toEqual({ action: 'commit (amend)', message: 'fix: typo: really' });
    expect(parseReflogSubject('branch: Created from HEAD')).toEqual({ action: 'branch', message: 'Created from HEAD' });
    expect(parseReflogSubject('odd entry')).toEqual({ action: 'odd entry', message: '' });
  });
});

describe('reflog', () => {
  it('lists HEAD and branch entries with commit, action, selector and time', async () => {
    const { repo, second } = lostCommits();
    repo.git(['switch', '-q', '-c', 'feature/ñ-x']);
    const workspace = await workspaceFor(repo.dir);

    const head = await workspace.reflog({ ref: 'HEAD' });
    expect(head.refs).toEqual(expect.arrayContaining(['HEAD', 'refs/heads/main', 'refs/heads/feature/ñ-x']));
    expect(head.entries[0]).toMatchObject({ index: 0, selector: 'HEAD@{0}', action: 'checkout', message: 'moving from main to feature/ñ-x' });
    const reset = head.entries.find((entry) => entry.action === 'reset');
    expect(reset.message).toMatch(/^moving to [0-9a-f]{40}$/);
    const lost = head.entries.find((entry) => entry.sha === second);
    expect(lost).toMatchObject({ action: 'commit', message: 'docs: two', short: second.slice(0, 7) });
    expect(lost.date).toBeGreaterThan(1_600_000_000);
    expect(head.hidden).toBe(0);

    const branch = await workspace.reflog({ ref: 'refs/heads/main' });
    expect(branch.entries.map((entry) => entry.action)).toContain('reset');
  });

  it('pages through long reflogs', async () => {
    const repo = createRepo();
    for (let i = 0; i < 7; i += 1) commitFile(repo, 'README.md', `v${i}\n`, `docs: v${i}`);
    const workspace = await workspaceFor(repo.dir);
    const first = await workspace.reflog({ ref: 'HEAD', limit: 3 });
    const second = await workspace.reflog({ ref: 'HEAD', skip: 3, limit: 3 });
    expect(first.entries.map((entry) => entry.index)).toEqual([0, 1, 2]);
    expect(first.more).toBe(true);
    expect(second.entries.map((entry) => entry.index)).toEqual([3, 4, 5]);
  });

  it('counts entries whose commit Git no longer has instead of offering them', async () => {
    const { repo, first } = lostCommits();
    rmSync(path.join(repo.dir, '.git', 'objects', first.slice(0, 2), first.slice(2)));
    const workspace = await workspaceFor(repo.dir);
    const head = await workspace.reflog({ ref: 'HEAD' });
    expect(head.entries.some((entry) => entry.sha === first)).toBe(false);
    expect(head.hidden).toBe(1);
    expect((await workspace.reflog({ ref: 'HEAD', skip: 1, limit: 1 })).hidden).toBeNull();
    await expect(workspace.reflogResetPreview({ sha: first })).rejects.toThrow(/no longer has this commit/);
  });

  it('does not count entries that deleted a reference as lost commits', async () => {
    const repo = createRepo();
    repo.git(['branch', '-M', 'trunk']);
    repo.git(['branch', '-M', 'main']);
    const head = await (await workspaceFor(repo.dir)).reflog({ ref: 'HEAD' });
    expect(head.hidden).toBe(0);
    expect(head.entries[0].commitSubject).toBe('chore: initial commit');
  });

  it('refuses references that are not HEAD or a local branch', async () => {
    const workspace = await workspaceFor(createRepo().dir);
    await expect(workspace.reflog({ ref: '--all' })).rejects.toThrow(/HEAD or a local branch/);
    await expect(workspace.reflog({ ref: 'refs/tags/v1' })).rejects.toThrow(/HEAD or a local branch/);
    await expect(workspace.reflog({ ref: 'refs/heads/missing' })).rejects.toThrow(/has no reflog/);
  });
});

describe('recovering from the reflog', () => {
  it('creates a recovery branch at an entry without touching the current branch', async () => {
    const { repo, base, second } = lostCommits();
    const workspace = await workspaceFor(repo.dir);
    await workspace.createBranch({ name: 'recovery/lost', from: second, checkout: false });
    expect(repo.git(['rev-parse', 'recovery/lost']).trim()).toBe(second);
    expect(repo.head()).toBe(base);
  });

  it('previews the commits that leave the branch, which are pushed, and which exist nowhere else', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    const base = repo.head();
    const pushed = commitFile(repo, 'docs/a.md', 'a\n', 'docs: a');
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    const kept = commitFile(repo, 'docs/b.md', 'b\n', 'docs: b');
    repo.git(['branch', 'keep', kept]);
    const local = commitFile(repo, 'docs/c.md', 'c\n', 'docs: c');
    const workspace = await workspaceFor(repo.dir);

    const preview = await workspace.reflogResetPreview({ sha: base });
    expect(preview).toMatchObject({ branch: 'main', head: local, target: { sha: base }, arriving: 0, truncated: false, changes: { tracked: 0, untracked: 0 } });
    expect(preview.leaving.map((commit) => [commit.sha, commit.published, commit.onlyHere])).toEqual([
      [local, false, true],
      [kept, false, false],
      [pushed, true, false],
    ]);
    expect(preview.leaving[2].remoteBranches).toEqual(['origin/main']);
  });

  it('resets to an entry, keeping uncommitted changes with soft and mixed', async () => {
    const { repo, second } = lostCommits();
    writeFileSync(path.join(repo.dir, 'README.md'), 'local edit\n');
    const workspace = await workspaceFor(repo.dir);
    const preview = await workspace.reflogResetPreview({ sha: second });
    expect(preview.arriving).toBe(2);
    expect(preview.changes).toEqual({ tracked: 1, untracked: 0 });
    const result = await workspace.reflogReset({ sha: second, mode: 'mixed' });
    expect(result.ok).toBe(true);
    expect(repo.head()).toBe(second);
    expect(repo.read('README.md')).toBe('local edit\n');
  });

  it('refuses a hard reset while there are uncommitted or untracked changes', async () => {
    const { repo, base, second } = lostCommits();
    writeFileSync(path.join(repo.dir, 'new file ñ.txt'), 'untracked\n');
    const workspace = await workspaceFor(repo.dir);
    await expect(workspace.reflogReset({ sha: second, mode: 'hard' })).rejects.toThrow(/hard reset is refused/);
    expect(repo.head()).toBe(base);
    expect(repo.read('new file ñ.txt')).toBe('untracked\n');
    rmSync(path.join(repo.dir, 'new file ñ.txt'));
    await workspace.reflogReset({ sha: second, mode: 'hard' });
    expect(repo.head()).toBe(second);
  });

  it('refuses unknown modes and malformed commits', async () => {
    const { repo, second } = lostCommits();
    const workspace = await workspaceFor(repo.dir);
    await expect(workspace.reflogReset({ sha: second, mode: 'keep' })).rejects.toThrow(/soft, mixed or hard/);
    await expect(workspace.reflogResetPreview({ sha: 'HEAD~1' })).rejects.toThrow(/Choose a reflog entry/);
  });

  it('runs as a destructive operation that is refused when HEAD moved since it was shown', async () => {
    const { repo, base, second } = lostCommits();
    const session = new DesktopSession({ env: process.env, dataDir: tempDir() });
    await session.open(repo.dir);
    const seen = repo.head();
    commitFile(repo, 'docs/elsewhere.md', 'x\n', 'docs: made in a terminal');
    await expect(session.call('reflogReset', { sha: second, mode: 'mixed', expect: { head: seen } })).rejects.toBeInstanceOf(StaleStateError);
    expect(repo.head()).not.toBe(second);
    await session.call('reflogReset', { sha: second, mode: 'soft', expect: { head: repo.head() } });
    expect(repo.head()).toBe(second);
    const [entry] = session.operations.history();
    expect(entry).toMatchObject({ type: 'reflogReset', status: 'succeeded' });
    expect(base).not.toBe(second);
  });
});
