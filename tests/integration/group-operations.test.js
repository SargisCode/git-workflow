import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GroupOperations } from '../../src/app/group-operations.js';
import { GroupOverview } from '../../src/app/group-overview.js';
import { GroupStore, dependencyOrder, findCycle } from '../../src/app/groups.js';
import { WorkflowServices } from '../../src/config/services.js';
import { cleanupTemp, createRemote, createRepo, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const services = () => new WorkflowServices(process.env);
const store = () => new GroupStore({ home: services().home, env: process.env });
const operations = () => new GroupOperations({ env: process.env, overview: new GroupOverview({ env: process.env, registry: services().registry }) });

function withRemote(files = { 'readme.md': 'hi\n' }) {
  const repo = createRepo({ files });
  const remote = createRemote();
  repo.git(['remote', 'add', 'origin', remote]);
  repo.git(['push', '-q', '-u', 'origin', 'HEAD:main']);
  repo.git(['branch', '-q', '--set-upstream-to=origin/main']);
  return { repo, remote };
}

function otherClone(remote) {
  const dir = path.join(tempDir('gw-other-'), 'other clone');
  execFileSync('git', ['clone', '-q', remote, dir]);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Other Person']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'other@example.com']);
  return dir;
}

describe('repository dependencies', () => {
  it('stores dependencies, refuses loops and orders repositories dependencies first', async () => {
    const groups = store();
    groups.create('App');
    const [ui, api, lib] = [createRepo(), createRepo(), createRepo()];
    for (const repo of [ui, api, lib]) await groups.addRepository('App', repo.dir);
    groups.setDependencies('App', ui.dir, [api.dir, lib.dir]);
    groups.setDependencies('App', api.dir, [lib.dir]);
    expect(dependencyOrder(groups.get('App'))).toEqual([lib.dir, api.dir, ui.dir]);
    expect(() => groups.setDependencies('App', lib.dir, [ui.dir])).toThrow(/loop/);
    expect(() => groups.setDependencies('App', lib.dir, [lib.dir])).toThrow(/itself/);
    expect(() => groups.setDependencies('App', lib.dir, ['/not/in/group'])).toThrow(/is not in/);
    expect(groups.get('App').dependencies).toHaveLength(3);

    groups.setDependencies('App', ui.dir, []);
    expect(groups.get('App').dependencies).toEqual([{ repository: api.dir, dependsOn: lib.dir }]);
    groups.removeRepository('App', lib.dir);
    expect(groups.get('App').dependencies).toEqual([]);
    const file = JSON.parse(readFileSync(services().home.groupsFile, 'utf8'));
    expect(file.groups[0].dependencies).toEqual([]);
  });

  it('detects loops in a hand-edited file', () => {
    expect(findCycle(['/a', '/b', '/c'], [{ repository: '/a', dependsOn: '/b' }, { repository: '/b', dependsOn: '/c' }, { repository: '/c', dependsOn: '/a' }])).toEqual(['/a', '/b', '/c', '/a']);
    expect(() => dependencyOrder({ name: 'X', repositories: ['/a', '/b'], dependencies: [{ repository: '/a', dependsOn: '/b' }, { repository: '/b', dependsOn: '/a' }] })).toThrow(/form a loop/);
  });
});

describe('group operations', () => {
  it('runs each repository on its own: one failure does not stop or undo the others', async () => {
    const groups = store();
    groups.create('Shop');
    const first = withRemote();
    const second = withRemote();
    const lonely = createRepo();
    const gone = createRepo();
    for (const dir of [first.repo.dir, second.repo.dir, lonely.dir, gone.dir]) await groups.addRepository('Shop', dir);
    renameSync(gone.dir, `${gone.dir}-moved`);

    const other = otherClone(first.remote);
    execFileSync('git', ['-C', other, 'commit', '-q', '--allow-empty', '-m', 'upstream work']);
    execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'HEAD:main']);
    second.repo.write('local.txt', 'mine\n');
    second.repo.git(['add', 'local.txt']);
    second.repo.git(['commit', '-q', '-m', 'local work']);

    const ops = operations();
    const group = groups.get('Shop');
    const plan = ops.plan(group);
    const run = async (operation, options) => Object.fromEntries(await Promise.all(plan.order.map(async (entry) => [entry.path, await ops.run(group, entry.path, operation, options)])));

    const fetched = await run('fetch');
    expect(fetched[first.repo.dir].status).toBe('ok');
    expect(fetched[lonely.dir]).toMatchObject({ status: 'skipped', message: 'No remote to fetch from.' });
    expect(fetched[gone.dir].status).toBe('failed');

    const pulled = await run('pull');
    expect(pulled[first.repo.dir]).toMatchObject({ status: 'ok', message: 'Fast-forwarded to the upstream branch.' });
    expect(pulled[second.repo.dir]).toMatchObject({ status: 'ok', message: 'Already up to date.' });
    expect(pulled[lonely.dir].status).toBe('skipped');
    expect(first.repo.git(['log', '-1', '--format=%s']).trim()).toBe('upstream work');

    const pushed = await run('push');
    expect(pushed[second.repo.dir]).toMatchObject({ status: 'ok', message: 'Pushed 1 commit to origin.' });
    expect(pushed[first.repo.dir]).toMatchObject({ status: 'skipped', message: 'Nothing to push.' });
    expect(execFileSync('git', ['-C', second.remote, 'log', '-1', '--format=%s', 'main'], { encoding: 'utf8' }).trim()).toBe('local work');

    const status = await run('status');
    expect(status[first.repo.dir]).toMatchObject({ status: 'ok' });
    expect(status[gone.dir].status).toBe('failed');
  });

  it('never force-pushes a diverged branch', async () => {
    const groups = store();
    groups.create('G');
    const { repo, remote } = withRemote();
    await groups.addRepository('G', repo.dir);
    const other = otherClone(remote);
    execFileSync('git', ['-C', other, 'commit', '-q', '--allow-empty', '-m', 'theirs']);
    execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'HEAD:main']);
    repo.git(['commit', '-q', '--allow-empty', '-m', 'mine']);
    repo.git(['fetch', '-q']);
    const result = await operations().run(groups.get('G'), repo.dir, 'push');
    expect(result.status).toBe('skipped');
    expect(result.message).toMatch(/never force-pushes/);
    expect(execFileSync('git', ['-C', remote, 'log', '-1', '--format=%s', 'main'], { encoding: 'utf8' }).trim()).toBe('theirs');
    const health = await operations().run(groups.get('G'), repo.dir, 'health');
    expect(health).toMatchObject({ status: 'failed' });
    expect(health.message).toMatch(/Diverged/);
  });

  it('checks health and compares a branch across repositories', async () => {
    const groups = store();
    groups.create('G');
    const a = createRepo({ files: { 'a.txt': 'a\n' } });
    const b = createRepo({ files: { 'b.txt': 'b\n' } });
    for (const repo of [a, b]) await groups.addRepository('G', repo.dir);
    a.git(['switch', '-q', '-c', 'feature/login']);
    a.git(['commit', '-q', '--allow-empty', '-m', 'login 1']);
    a.git(['commit', '-q', '--allow-empty', '-m', 'login 2']);
    const base = a.git(['branch', '--format=%(refname:short)']).split('\n').find((name) => name && name !== 'feature/login');
    const ops = operations();
    const group = groups.get('G');
    expect(await ops.run(group, a.dir, 'compare', { branch: 'feature/login', base })).toMatchObject({ status: 'ok', compare: { ahead: 2, behind: 0 } });
    expect(await ops.run(group, b.dir, 'compare', { branch: 'feature/login', base })).toMatchObject({ status: 'skipped', compare: { exists: false } });
    expect(await ops.run(group, a.dir, 'compare', { branch: '--all', base })).toMatchObject({ status: 'failed' });
    expect(await ops.run(group, a.dir, 'health')).toMatchObject({ status: 'ok', message: 'Healthy. "feature/login" has no upstream branch.' });
    a.git(['switch', '-q', '--detach']);
    expect(await ops.run(group, a.dir, 'health')).toMatchObject({ status: 'failed', message: 'HEAD is detached.' });
    await expect(ops.run(group, '/elsewhere', 'fetch')).rejects.toThrow(/is not in/);
    await expect(ops.run(group, a.dir, 'reset')).rejects.toThrow(/Choose status/);
  });

  it('lists commits across repositories, filtered by author, date and branch', async () => {
    const groups = store();
    groups.create('G');
    const a = createRepo({ files: { 'a.txt': 'a\n' } });
    const b = createRepo({ files: { 'b.txt': 'b\n' } });
    for (const repo of [a, b]) await groups.addRepository('G', repo.dir);
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Zoë Builder', GIT_AUTHOR_EMAIL: 'zoe@example.com', GIT_AUTHOR_DATE: '2024-03-05T10:00:00Z', GIT_COMMITTER_DATE: '2024-03-05T10:00:00Z' };
    execFileSync('git', ['-C', b.dir, 'commit', '-q', '--allow-empty', '-m', 'zoe change'], { env });
    a.git(['switch', '-q', '-c', 'release']);
    a.git(['commit', '-q', '--allow-empty', '-m', 'release prep']);
    a.git(['switch', '-q', '-']);

    const ops = operations();
    const group = groups.get('G');
    const all = await ops.commits(group, {});
    expect(all.commits.map((commit) => commit.repositoryName)).toEqual(expect.arrayContaining([path.basename(a.dir), path.basename(b.dir)]));
    const zoe = await ops.commits(group, { author: 'zoë' });
    expect(zoe.commits.map((commit) => commit.subject)).toEqual(['zoe change']);
    expect(zoe.commits[0]).toMatchObject({ repository: b.dir, author: 'Zoë Builder' });
    const dated = await ops.commits(group, { since: '2024-03-01', until: '2024-03-31' });
    expect(dated.commits.map((commit) => commit.subject)).toEqual(['zoe change']);
    const release = await ops.commits(group, { branch: 'release' });
    expect(release.commits[0].subject).toBe('release prep');
    expect(release.skipped).toEqual([{ path: b.dir, name: path.basename(b.dir), message: 'No branch named release.' }]);
    await expect(ops.commits(group, { since: 'yesterday' })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(ops.commits(group, { branch: 'a..b' })).rejects.toThrow(/valid branch/);
  });
});
