import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { GroupOverview } from '../../src/app/group-overview.js';
import { attentionReasons } from '../../src/app/home-overview.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { ConflictForecast } from '../../src/git/forecast.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function open(dir) {
  return Repository.open(new GitClient({ cwd: dir, env: process.env }));
}

function commitFile(repo, file, text, message) {
  writeFileSync(path.join(repo.dir, file), text);
  repo.git(['add', '--', file]);
  repo.git(['commit', '-q', '-m', message]);
}

function cloneOf(remote, name) {
  const dir = tempDir('gw-clone-');
  git(dir, ['clone', '-q', remote, '.']);
  git(dir, ['config', 'user.name', name]);
  git(dir, ['config', 'user.email', `${name.toLowerCase()}@example.com`]);
  return { dir, git: (args) => git(dir, args) };
}

function setUp() {
  const remote = createRemote();
  const repo = createRepo();
  commitFile(repo, 'shared.txt', 'one\ntwo\nthree\n', 'chore: shared file');
  repo.git(['remote', 'add', 'origin', remote]);
  repo.git(['push', '-q', '-u', 'origin', 'main']);
  repo.git(['remote', 'set-head', 'origin', 'main']);
  repo.git(['switch', '-q', '-c', 'feature']);
  return { remote, repo };
}

const snapshot = (repo) => ({
  status: repo.git(['status', '--porcelain=v1', '--untracked-files=all']),
  head: repo.git(['rev-parse', 'HEAD']),
  refs: repo.git(['for-each-ref', '--format=%(refname) %(objectname)']),
  index: repo.git(['ls-files', '-s']),
});

describe('conflict forecast', () => {
  it('reports a clean merge and when there is nothing new', async () => {
    const { remote, repo } = setUp();
    commitFile(repo, 'feature.txt', 'feature\n', 'feat: feature');
    const other = cloneOf(remote, 'Ana');
    commitFile(other, 'other.txt', 'other\n', 'feat: other file');
    other.git(['push', '-q', 'origin', 'main']);
    repo.git(['fetch', '-q', 'origin']);
    const forecast = (await open(repo.dir)).forecast;

    const result = await forecast.check('origin/main');
    expect(result).toMatchObject({ available: true, clean: true, files: [], behind: 1, ahead: 1, upToDate: false });
    repo.git(['merge', '-q', '--no-edit', 'origin/main']);
    expect(await forecast.check('origin/main')).toMatchObject({ clean: true, upToDate: true, behind: 0 });
  });

  it('predicts conflicts with the default branch without changing anything', async () => {
    const { remote, repo } = setUp();
    commitFile(repo, 'shared.txt', 'one\nOURS\nthree\n', 'feat: our change');
    writeFileSync(path.join(repo.dir, 'notes.txt'), 'uncommitted\n');
    const other = cloneOf(remote, 'Ana');
    commitFile(other, 'shared.txt', 'one\nTHEIRS\nthree\n', 'feat: their change');
    other.git(['push', '-q', 'origin', 'main']);
    repo.git(['fetch', '-q', 'origin']);
    const before = snapshot(repo);
    const workspace = new AppWorkspace({ repo: await open(repo.dir), services: new WorkflowServices(process.env), env: process.env });

    const scan = await workspace.forecast();
    expect(scan).toMatchObject({ available: true, branch: 'feature' });
    const main = scan.results.find((entry) => entry.role === 'main');
    expect(main).toMatchObject({ target: 'origin/main', clean: false, behind: 1 });
    expect(main.files).toEqual([{ path: 'shared.txt', changedBy: expect.objectContaining({ author: 'Ana', subject: 'feat: their change' }) }]);
    expect(snapshot(repo)).toEqual(before);
    expect(readdirSync(path.join(repo.dir, '.git'))).not.toContain('MERGE_HEAD');

    const single = await workspace.forecast({ target: 'origin/main' });
    expect(single.files.map((file) => file.path)).toEqual(['shared.txt']);
  });

  it('finds a teammate branch that edits the same lines, and ignores ones that do not', async () => {
    const { remote, repo } = setUp();
    commitFile(repo, 'shared.txt', 'one\nOURS\nthree\n', 'feat: our change');
    const other = cloneOf(remote, 'Ben');
    other.git(['switch', '-q', '-c', 'ben/clash']);
    commitFile(other, 'shared.txt', 'one\nBEN\nthree\n', 'feat: ben edits the same line');
    other.git(['push', '-q', 'origin', 'ben/clash']);
    other.git(['switch', '-q', '-c', 'ben/elsewhere', 'main']);
    commitFile(other, 'shared.txt', 'zero\none\ntwo\nthree\n', 'feat: ben edits another line');
    other.git(['push', '-q', 'origin', 'ben/elsewhere']);
    other.git(['switch', '-q', '-c', 'ben/unrelated', 'main']);
    commitFile(other, 'docs.txt', 'docs\n', 'docs: unrelated');
    other.git(['push', '-q', 'origin', 'ben/unrelated']);
    repo.git(['fetch', '-q', 'origin']);

    const scan = await (await open(repo.dir)).forecast.scan();
    const teammates = scan.results.filter((entry) => entry.role === 'teammate');
    expect(teammates.map((entry) => entry.target)).toEqual(['origin/ben/clash']);
    expect(teammates[0]).toMatchObject({ author: 'Ben', clean: false, files: [{ path: 'shared.txt' }] });
    expect(scan.results.find((entry) => entry.role === 'main')).toMatchObject({ clean: true, upToDate: true });
  });

  it('marks repositories that will conflict in the Home and group overview', async () => {
    const { remote, repo } = setUp();
    commitFile(repo, 'shared.txt', 'one\nOURS\nthree\n', 'feat: our change');
    const other = cloneOf(remote, 'Ana');
    commitFile(other, 'shared.txt', 'one\nTHEIRS\nthree\n', 'feat: their change');
    other.git(['push', '-q', 'origin', 'main']);
    repo.git(['fetch', '-q', 'origin']);

    const item = await new GroupOverview({ env: process.env, registry: { registrationStatus: async () => 'no' } }).inspect(repo.dir);
    expect(item.forecast).toEqual({ target: 'origin/main', files: 1 });
    expect(attentionReasons(item)).toContain('Will conflict with origin/main (1 file)');
  });

  it('says it is not available on Git older than 2.38 instead of guessing', async () => {
    const old = new ConflictForecast({ git: { output: async () => 'git version 2.37.1' }, currentBranch: async () => 'feature' });
    expect(await old.check('origin/main')).toEqual({ target: 'origin/main', available: false });
    expect(await old.scan()).toEqual({ available: false, branch: 'feature', results: [] });
    expect(await old.quick()).toBeNull();
  });

  it('refuses bad targets', async () => {
    const { repo } = setUp();
    const forecast = (await open(repo.dir)).forecast;
    await expect(forecast.check('--output=x')).rejects.toThrow('Choose a branch to check against.');
    await expect(forecast.check('origin/nope')).rejects.toThrow('There is no branch "origin/nope".');
  });
});
