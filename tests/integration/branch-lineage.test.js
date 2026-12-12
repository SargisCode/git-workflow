import { afterEach, describe, expect, it } from 'vitest';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function lineageOf(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return opened.lineage;
}

function commit(repo, file, message, author) {
  repo.write(file, `${message}\n`);
  repo.git(['add', file]);
  const identity = author ? ['-c', `user.name=${author}`, '-c', `user.email=${author.toLowerCase()}@example.invalid`] : [];
  repo.git([...identity, 'commit', '-q', '-m', message]);
}

function parents(tree) {
  return Object.fromEntries(tree.nodes.map((node) => [node.name, [node.parent, node.parentSource]]));
}

function build() {
  const repo = createRepo();
  repo.git(['switch', '-q', '-c', 'feature']);
  commit(repo, 'frontend/one.js', 'feat: one', 'Ann');
  commit(repo, 'frontend/two.js', 'feat: two', 'Bob');
  repo.git(['branch', 'feature-sub', 'feature']);
  repo.git(['switch', '-q', '-c', 'fix']);
  commit(repo, 'backend/fix.js', 'fix: crash', 'Ann');
  repo.git(['switch', '-q', 'main']);
  repo.git(['branch', '-m', 'fix', 'hotfix']);
  commit(repo, 'docs/readme.md', 'docs: readme');
  return repo;
}

describe('branch lineage', () => {
  it('nests branches under the branch they were created from, as Git recorded it', async () => {
    const repo = build();
    const tree = await (await lineageOf(repo)).describe();
    expect(tree.base).toBe('main');
    expect(parents(tree)).toEqual({
      main: [null, null],
      feature: ['main', 'reflog'],
      'feature-sub': ['feature', 'reflog'],
      hotfix: ['feature', 'reflog'],
    });
    const byName = Object.fromEntries(tree.nodes.map((node) => [node.name, node]));
    expect(byName.main.children.sort()).toEqual(['feature']);
    expect(byName.feature.children.sort()).toEqual(['feature-sub', 'hotfix']);
    expect(byName.feature).toMatchObject({ aheadOfParent: 2, behindParent: 1, isDefault: false });
    expect(byName.hotfix.created).toMatchObject({ by: 'Test User', from: 'feature' });
  });

  it('infers the tree from history when the reflog is gone, without cycles', async () => {
    const repo = build();
    repo.git(['reflog', 'expire', '--expire=now', '--all']);
    const tree = await (await lineageOf(repo)).describe();
    expect(parents(tree)).toEqual({
      main: [null, null],
      feature: ['main', 'history'],
      'feature-sub': ['feature', 'history'],
      hotfix: ['feature', 'history'],
    });
  });

  it('keeps unrelated histories as separate roots', async () => {
    const repo = build();
    repo.git(['switch', '-q', '--orphan', 'pages']);
    commit(repo, 'index.html', 'pages: start');
    const tree = await (await lineageOf(repo)).describe();
    expect(tree.nodes.find((node) => node.name === 'pages')).toMatchObject({ parent: null });
  });

  it('describes a branch: origin, creator, fork point, its own commits, authors and changes', async () => {
    const repo = build();
    const details = await (await lineageOf(repo)).details('feature');
    expect(details).toMatchObject({
      kind: 'local',
      name: 'feature',
      parent: 'main',
      parentSource: 'reflog',
      aheadOfParent: 2,
      behindParent: 1,
      merged: false,
      totalCommits: 2,
      created: { by: 'Test User', from: 'main' },
      fork: { subject: 'chore: initial commit' },
      firstCommit: { subject: 'feat: one', author: 'Ann' },
      tip: { subject: 'feat: two', author: 'Bob' },
      stat: { files: 2, insertions: 2, deletions: 0 },
    });
    expect(details.children.sort()).toEqual(['feature-sub', 'hotfix']);
    expect(details.commits.map((entry) => entry.subject)).toEqual(['feat: two', 'feat: one']);
    expect(details.authors.map((entry) => [entry.name, entry.commits])).toEqual([['Bob', 1], ['Ann', 1]]);
  });

  it('notices a branch that was merged into its parent', async () => {
    const repo = build();
    repo.git(['merge', '-q', '--no-edit', 'hotfix']);
    const details = await (await lineageOf(repo)).details('feature');
    expect(details.merged).toBe(true);
  });

  it('builds a tree of remote branches from history and describes them', async () => {
    const repo = build();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', 'origin', 'main', 'feature', 'feature-sub', 'hotfix']);
    repo.git(['branch', '-q', '--set-upstream-to=origin/feature', 'feature']);
    const lineage = await lineageOf(repo);
    const tree = await lineage.describe();
    const remoteParents = Object.fromEntries(tree.remoteNodes.map((node) => [node.name, [node.parent, node.parentSource]]));
    expect(remoteParents).toEqual({
      'origin/main': [null, null],
      'origin/feature': ['origin/main', 'local'],
      'origin/feature-sub': ['origin/feature', 'local'],
      'origin/hotfix': ['origin/feature', 'local'],
    });
    const feature = tree.remoteNodes.find((node) => node.name === 'origin/feature');
    expect(feature).toMatchObject({ short: 'feature', remote: 'origin', trackedBy: ['feature'], aheadOfParent: 2, behindParent: 1, isDefault: false });
    expect(tree.remoteNodes.find((node) => node.name === 'origin/main')).toMatchObject({ isDefault: true, children: ['origin/feature'] });
    const details = await lineage.details('origin/hotfix');
    expect(details).toMatchObject({ kind: 'remote', parent: 'origin/feature', comparedTo: 'origin/feature', totalCommits: 1, trackedBy: [], stat: { files: 1 } });
    expect(details.commits.map((entry) => entry.subject)).toEqual(['fix: crash']);
    repo.git(['reflog', 'expire', '--expire=now', '--all']);
    const inferred = await lineage.describe();
    expect(Object.fromEntries(inferred.remoteNodes.map((node) => [node.name, [node.parent, node.parentSource]]))).toEqual({
      'origin/main': [null, null],
      'origin/feature': ['origin/main', 'history'],
      'origin/feature-sub': ['origin/feature', 'history'],
      'origin/hotfix': ['origin/feature', 'history'],
    });
  });

  it('refuses an unknown branch', async () => {
    const repo = build();
    await expect((await lineageOf(repo)).details('nope')).rejects.toThrow('There is no branch "nope"');
  });
});
