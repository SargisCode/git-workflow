import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopSession } from '../../desktop/session.js';
import { cleanupTemp, createRepo, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function setUp() {
  const session = new DesktopSession({ env: process.env, dataDir: tempDir() });
  const repo = createRepo();
  session.groups.create('Shop');
  session.groups.create('Admin');
  await session.groups.addRepository('Shop', repo.dir);
  await session.groups.addRepository('Admin', repo.dir);
  await session.open(repo.dir);
  return { session, repo };
}

describe('removing a repository from git-workflow', () => {
  it('reports where git-workflow keeps it', async () => {
    const { session, repo } = await setUp();
    const usage = await session.repositoryUsage(repo.dir);
    expect(usage).toMatchObject({ path: repo.dir, exists: true, open: true, recent: true, groups: ['Shop', 'Admin'] });
    expect(usage.registration).toEqual(expect.any(String));
  });

  it('removes only what was chosen, closes it when open, and never touches the folder', async () => {
    const { session, repo } = await setUp();
    const head = repo.head();
    const result = await session.removeRepository({ path: repo.dir, recent: true, groups: true });
    expect(result).toMatchObject({ removed: { recent: true, registration: null, groups: ['Shop', 'Admin'] }, closed: true, problems: [] });
    expect(session.repository).toBeNull();
    expect(session.recent()).toEqual([]);
    expect(session.groups.list().map((group) => group.repositories)).toEqual([[], []]);
    expect((await session.repositoryUsage(repo.dir)).registration).not.toBeNull();

    const unregistered = await session.removeRepository({ path: repo.dir, registration: true });
    expect(unregistered.removed.registration).toEqual(expect.any(String));
    expect(await session.repositoryUsage(repo.dir)).toMatchObject({ recent: false, registration: null, groups: [] });
    expect(existsSync(path.join(repo.dir, '.git'))).toBe(true);
    expect(repo.head()).toBe(head);
    expect(repo.git(['status', '--porcelain'])).toBe('');
  });

  it('removes a repository whose folder was deleted', async () => {
    const { session, repo } = await setUp();
    session.close();
    rmSync(repo.dir, { recursive: true, force: true });
    const usage = await session.repositoryUsage(repo.dir);
    expect(usage).toMatchObject({ exists: false, open: false, recent: true, groups: ['Shop', 'Admin'] });
    expect(usage.registration).not.toBeNull();
    const result = await session.removeRepository({ path: repo.dir, recent: true, registration: true, groups: true });
    expect(result.problems).toEqual([]);
    expect(await session.repositoryUsage(repo.dir)).toMatchObject({ recent: false, registration: null, groups: [] });
  });

  it('removes a linked worktree by its main repository', async () => {
    const { session, repo } = await setUp();
    const worktree = path.join(tempDir(), 'wt');
    repo.git(['worktree', 'add', '-q', '-b', 'side', worktree]);
    await session.open(worktree);
    const usage = await session.repositoryUsage(worktree);
    expect(usage).toMatchObject({ path: repo.dir, open: true, recent: true, groups: ['Shop', 'Admin'] });
    await session.removeRepository({ path: worktree, recent: true, registration: true, groups: true });
    expect(session.recent()).toEqual([]);
    expect(await session.repositoryUsage(repo.dir)).toMatchObject({ recent: false, registration: null, groups: [] });
    expect(existsSync(worktree)).toBe(true);
  });

  it('refuses a relative path', async () => {
    const { session } = await setUp();
    await expect(session.repositoryUsage('relative')).rejects.toThrow('Choose a repository');
  });
});
