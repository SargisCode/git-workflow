import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GroupOverview } from '../../src/app/group-overview.js';
import { GroupStore } from '../../src/app/groups.js';
import { HomeOverview } from '../../src/app/home-overview.js';
import { WorkflowServices } from '../../src/config/services.js';
import { cleanupTemp, createRemote, createRepo, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const services = () => new WorkflowServices(process.env);
const store = () => new GroupStore({ home: services().home, env: process.env });

describe('GroupStore', () => {
  it('creates, renames and deletes groups in ~/.git-workflow/config/groups.json', () => {
    const groups = store();
    expect(groups.list()).toEqual([]);
    groups.create('  Shop   app ');
    groups.create('Admin');
    expect(groups.list().map((group) => group.name)).toEqual(['Shop app', 'Admin']);
    expect(() => groups.create('shop APP')).toThrow('already exists');
    expect(() => groups.create('   ')).toThrow('Enter a group name');
    expect(() => groups.create('x'.repeat(61))).toThrow('at most 60');

    groups.rename('shop app', 'Shop');
    expect(() => groups.rename('Shop', 'admin')).toThrow('already exists');
    groups.remove('Admin');
    expect(groups.list()).toEqual([{ name: 'Shop', repositories: [], dependencies: [] }]);
    expect(() => groups.remove('Admin')).toThrow('no group named');

    const file = JSON.parse(readFileSync(services().home.groupsFile, 'utf8'));
    expect(file).toEqual({ version: 1, groups: [{ name: 'Shop', repositories: [] }] });
  });

  it('adds repositories by their main directory, once, and removes them without touching them', async () => {
    const groups = store();
    groups.create('Shop');
    const frontend = createRepo();
    const backend = createRepo();
    mkdirSync(path.join(backend.dir, 'nested'), { recursive: true });

    expect(await groups.addRepository('Shop', frontend.dir)).toBe(frontend.dir);
    expect(await groups.addRepository('Shop', path.join(backend.dir, 'nested'))).toBe(backend.dir);
    await expect(groups.addRepository('Shop', frontend.dir)).rejects.toThrow('already in "Shop"');
    await expect(groups.addRepository('Shop', tempDir())).rejects.toThrow('is not a Git repository');
    await expect(groups.addRepository('Shop', 'relative/path')).rejects.toThrow('Choose the folder');
    expect(groups.get('Shop').repositories).toEqual([frontend.dir, backend.dir]);
    expect(groups.groupsOf(frontend.dir)).toEqual(['Shop']);

    groups.removeRepository('Shop', frontend.dir);
    expect(groups.get('Shop').repositories).toEqual([backend.dir]);
    expect(frontend.git(['status', '--porcelain'])).toBe('');
  });

  it('adds a linked worktree as its main repository', async () => {
    const groups = store();
    groups.create('Shop');
    const repo = createRepo();
    const worktree = path.join(tempDir(), 'wt');
    repo.git(['worktree', 'add', '-q', '-b', 'side', worktree]);
    expect(await groups.addRepository('Shop', worktree)).toBe(repo.dir);
  });

  it('reports a damaged groups file instead of overwriting it', () => {
    const file = services().home.groupsFile;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{ not json');
    expect(() => store().list()).toThrow('not valid JSON');
    writeFileSync(file, JSON.stringify({ version: 1, groups: [{ name: 'x', repositories: ['relative'] }] }));
    const error = (() => {
      try {
        store().create('y');
      } catch (caught) {
        return caught;
      }
    })();
    expect(error.problems).toEqual(['group 1 needs "repositories" as a list of absolute paths']);
    expect(readFileSync(file, 'utf8')).toContain('relative');
  });
});

describe('GroupOverview', () => {
  it('summarizes every repository of a group: branch, sync state, changes and last commit', async () => {
    const groups = store();
    groups.create('Shop');

    const clean = createRepo();
    const dirty = createRepo();
    dirty.write('frontend/app.js', 'changed\n');
    dirty.write('frontend/new.js', 'new\n');
    dirty.write('backend/server.js', 'staged\n');
    dirty.git(['add', 'backend/server.js']);
    dirty.git(['stash', 'push', '-q', '--', 'frontend/app.js']);
    dirty.write('frontend/app.js', 'changed again\n');

    const ahead = createRepo();
    const remote = createRemote();
    ahead.git(['remote', 'add', 'origin', remote]);
    ahead.git(['push', '-q', '-u', 'origin', 'main']);
    ahead.git(['commit', '-q', '--allow-empty', '-m', 'feat: unpublished']);

    const gone = createRepo();
    for (const repo of [clean, dirty, ahead, gone]) await groups.addRepository('Shop', repo.dir);
    rmSync(gone.dir, { recursive: true, force: true });

    const overview = await new GroupOverview({ env: process.env, registry: services().registry }).describe(groups.get('Shop'));
    const [first, second, third, fourth] = overview.repositories;

    expect(first).toMatchObject({ state: 'clean', branch: 'main', upstream: null, registered: true, stashes: 0 });
    expect(first.lastCommit).toMatchObject({ subject: 'chore: initial commit', author: 'Test User' });
    expect(second).toMatchObject({ state: 'changes', changes: { staged: 1, unstaged: 1, untracked: 1, conflicted: 0 }, stashes: 1 });
    expect(third).toMatchObject({ state: 'sync', upstream: 'origin/main', ahead: 1, behind: 0 });
    expect(third.lastCommit.subject).toBe('feat: unpublished');
    expect(fourth).toMatchObject({ state: 'missing', missing: true, path: gone.dir });
    expect(overview.summary).toEqual({ total: 4, clean: 1, changes: 1, sync: 1, attention: 0, missing: 1, error: 0, forecast: 0 });
  });

  it('flags a repository in the middle of a merge, and one with no commits', async () => {
    const groups = store();
    groups.create('Shop');
    const merging = createRepo();
    merging.git(['switch', '-q', '-c', 'side']);
    merging.write('README.md', 'side\n');
    merging.git(['commit', '-qam', 'side']);
    merging.git(['switch', '-q', 'main']);
    merging.write('README.md', 'main\n');
    merging.git(['commit', '-qam', 'main']);
    try {
      merging.git(['merge', '-q', 'side']);
    } catch {}
    const empty = createRepo({ commit: false });
    await groups.addRepository('Shop', merging.dir);
    await groups.addRepository('Shop', empty.dir);

    const { repositories } = await new GroupOverview({ env: process.env, registry: services().registry }).describe(groups.get('Shop'));
    expect(repositories[0]).toMatchObject({ state: 'attention', operation: 'merge', changes: { conflicted: 1 } });
    expect(repositories[1]).toMatchObject({ head: null, lastCommit: null, branch: 'main' });
  });
});

describe('HomeOverview', () => {
  it('combines groups, recent and registered repositories, inspecting each folder once, and lists what needs attention', async () => {
    const groups = store();
    groups.create('Shop');
    groups.create('Empty');
    const web = createRepo();
    const api = createRepo();
    api.write('backend/server.js', 'changed\n');
    const remote = createRemote();
    web.git(['remote', 'add', 'origin', remote]);
    web.git(['push', '-q', '-u', 'origin', 'main']);
    web.git(['commit', '-q', '--allow-empty', '-m', 'feat: unpublished']);
    const gone = createRepo();
    for (const repo of [web, api, gone]) await groups.addRepository('Shop', repo.dir);
    rmSync(gone.dir, { recursive: true, force: true });

    const overview = new GroupOverview({ env: process.env, registry: services().registry });
    const inspected = [];
    const counting = { inspectAll: (dirs) => (inspected.push(...dirs), overview.inspectAll(dirs)) };
    const home = await new HomeOverview({ overview: counting }).describe({
      groups: groups.list(),
      recent: [api.dir, web.dir],
      registered: [{ name: 'web-1234', path: web.dir }],
    });

    expect(inspected.sort()).toEqual([web.dir, api.dir, gone.dir].sort());
    expect(home.totals).toEqual({ repositories: 3, groups: 2, attention: 2, changes: 1 });
    const name = path.basename(web.dir);
    expect(home.groups).toEqual([
      {
        name: 'Shop',
        summary: { total: 3, clean: 0, changes: 1, sync: 1, attention: 0, missing: 1, error: 0, forecast: 0 },
        repositories: [
          { name, path: web.dir, state: 'sync', branch: 'main' },
          { name, path: api.dir, state: 'changes', branch: 'main' },
          { name, path: gone.dir, state: 'missing', branch: null },
        ],
      },
      { name: 'Empty', summary: { total: 0, clean: 0, changes: 0, sync: 0, attention: 0, missing: 0, error: 0, forecast: 0 }, repositories: [] },
    ]);
    expect(home.recent.map((item) => item.path)).toEqual([api.dir, web.dir]);
    expect(home.registered[0]).toMatchObject({ path: web.dir, registration: 'web-1234', state: 'sync' });
    expect(home.attention.map((item) => [item.path, item.reasons])).toEqual([
      [gone.dir, ['Folder missing']],
      [web.dir, ['1 commit to push']],
    ]);
    expect(home.repositories.map((item) => [item.path, item.groups])).toEqual([
      [api.dir, ['Shop']],
      [web.dir, ['Shop']],
      [gone.dir, ['Shop']],
    ]);
  });
});
