import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const DIR = 'notes ñ';

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

function stack() {
  const repo = createRepo();
  const base = repo.git(['rev-parse', 'HEAD']);
  for (const [name, author] of [['a', 'Ana <ana@example.com>'], ['b', 'Ben <ben@example.com>'], ['c', 'Cy <cy@example.com>'], ['d', 'Dee <dee@example.com>']]) {
    repo.write(`${DIR}/${name} [1].txt`, `${name}\n`);
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', `feat: add ${name}`, '-m', `Body of ${name}.`, `--author=${author}`, '--date=2020-01-02T03:04:05Z']);
  }
  return { repo, base };
}

const subjects = (repo, base) => repo.git(['log', '--reverse', '--format=%s', `${base}..HEAD`]).split('\n');
const steps = (plan, actions) => plan.commits.map((commit, index) => ({ sha: commit.sha, ...actions[index] }));

describe('editing history', () => {
  it('reorders, rewords, squashes, fixes up and drops commits', async () => {
    const { repo, base } = stack();
    const workspace = await workspaceFor(repo);
    const plan = await workspace.rewritePlan({ base });
    expect(plan.supported).toBe(true);
    expect(plan.commits.map((commit) => commit.subject)).toEqual(['feat: add a', 'feat: add b', 'feat: add c', 'feat: add d']);
    const [a, b, c, d] = plan.commits;
    const result = await workspace.rewriteHistory({
      base,
      head: plan.head,
      steps: [
        { sha: c.sha, action: 'reword', message: 'feat: add c first ñ\n\nNew body.' },
        { sha: a.sha, action: 'pick' },
        { sha: b.sha, action: 'squash', message: 'feat: add a and b' },
        { sha: d.sha, action: 'drop' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(subjects(repo, base)).toEqual(['feat: add c first ñ', 'feat: add a and b']);
    expect(repo.git(['log', '-1', '--format=%B', 'HEAD~1'])).toBe('feat: add c first ñ\n\nNew body.');
    expect(repo.git(['log', '-1', '--format=%an <%ae> %aI', 'HEAD~1'])).toBe('Cy <cy@example.com> 2020-01-02T03:04:05Z');
    expect(repo.git(['log', '-1', '--format=%an', 'HEAD'])).toBe('Ana');
    expect(repo.exists(`${DIR}/d [1].txt`)).toBe(false);
    expect(readFileSync(path.join(repo.dir, DIR, 'b [1].txt'), 'utf8')).toBe('b\n');
    expect(result.rewrite.backup).toMatch(/^main-backup-\d{8}-\d{6}$/);
    expect(repo.git(['rev-parse', result.rewrite.backup])).toBe(plan.head);
    expect(repo.git(['branch', '--show-current'])).toBe('main');
  });

  it('keeps the message of the earlier commit on fixup and keeps untouched commits as they were', async () => {
    const { repo, base } = stack();
    const workspace = await workspaceFor(repo);
    const plan = await workspace.rewritePlan({ base });
    const [a, b] = plan.commits;
    await workspace.rewriteHistory({ base, head: plan.head, steps: steps(plan, [{ action: 'pick' }, { action: 'pick' }, { action: 'pick' }, { action: 'fixup' }]), backup: false });
    expect(subjects(repo, base)).toEqual(['feat: add a', 'feat: add b', 'feat: add c']);
    expect(repo.git(['rev-parse', 'HEAD~2'])).toBe(a.sha);
    expect(repo.git(['rev-parse', 'HEAD~1'])).toBe(b.sha);
    expect(repo.git(['log', '-1', '--format=%B', 'HEAD'])).toBe('feat: add c\n\nBody of c.');
    expect(repo.git(['branch', '--list', '*backup*'])).toBe('');
  });

  it('changes nothing when the plan keeps everything as it is', async () => {
    const { repo, base } = stack();
    const workspace = await workspaceFor(repo);
    const plan = await workspace.rewritePlan({ base });
    const result = await workspace.rewriteHistory({ base, head: plan.head, steps: steps(plan, Array(4).fill({ action: 'pick' })) });
    expect(result.rewrite.changed).toBe(false);
    expect(repo.git(['rev-parse', 'HEAD'])).toBe(plan.head);
    expect(repo.git(['branch', '--list', '*backup*'])).toBe('');
  });

  it('changes nothing when a commit conflicts in the new order', async () => {
    const repo = createRepo();
    const base = repo.git(['rev-parse', 'HEAD']);
    for (const text of ['one\n', 'one\ntwo\n']) {
      repo.write('story.txt', text);
      repo.git(['add', '-A']);
      repo.git(['commit', '-q', '-m', `feat: ${text.trim().split('\n').at(-1)}`]);
    }
    const workspace = await workspaceFor(repo);
    const plan = await workspace.rewritePlan({ base });
    const [first, second] = plan.commits;
    await expect(
      workspace.rewriteHistory({ base, head: plan.head, steps: [{ sha: second.sha, action: 'pick' }, { sha: first.sha, action: 'pick' }] }),
    ).rejects.toThrow(/conflicts .* nothing was changed/);
    expect(repo.git(['rev-parse', 'HEAD'])).toBe(plan.head);
    expect(repo.git(['branch', '--list', '*backup*'])).toBe('');
    expect(repo.git(['status', '--porcelain'])).toBe('');
  });

  it('marks commits that are already on a remote', async () => {
    const { repo, base } = stack();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', 'origin', 'HEAD~2:refs/heads/main']);
    repo.git(['fetch', '-q', 'origin']);
    const plan = await (await workspaceFor(repo)).rewritePlan({ base });
    expect(plan.commits.map((commit) => commit.published)).toEqual([true, true, false, false]);
  });

  it('refuses unsafe or invalid requests', async () => {
    const { repo, base } = stack();
    const workspace = await workspaceFor(repo);
    const plan = await workspace.rewritePlan({ base });
    const keep = steps(plan, Array(4).fill({ action: 'pick' }));
    await expect(workspace.rewriteHistory({ base, head: base, steps: keep })).rejects.toThrow(/changed since the editor was opened/);
    await expect(workspace.rewriteHistory({ base, head: plan.head, steps: keep.slice(1) })).rejects.toThrow(/commit list changed/);
    await expect(workspace.rewriteHistory({ base, head: plan.head, steps: [keep[0], keep[0], keep[2], keep[3]] })).rejects.toThrow(/commit list changed/);
    await expect(workspace.rewriteHistory({ base, head: plan.head, steps: [{ ...keep[0], action: 'exec' }, ...keep.slice(1)] })).rejects.toThrow(/picked, reworded/);
    await expect(workspace.rewriteHistory({ base, head: plan.head, steps: [{ ...keep[0], action: 'squash', message: 'x' }, ...keep.slice(1)] })).rejects.toThrow(/first kept commit/);
    await expect(workspace.rewriteHistory({ base, head: plan.head, steps: keep.map((step) => ({ ...step, action: 'drop' })) })).rejects.toThrow(/Keep at least one/);
    await expect(workspace.rewriteHistory({ base, head: plan.head, steps: [{ ...keep[0], action: 'reword', message: '   ' }, ...keep.slice(1)] })).rejects.toThrow(/needs a message/);
    await expect(workspace.rewritePlan({ base: plan.head })).rejects.toThrow(/older commit/);
    await expect(workspace.rewritePlan({ base: '--all' })).rejects.toThrow(/Choose the commit/);
    repo.write(`${DIR}/a [1].txt`, 'edited\n');
    await expect(workspace.rewriteHistory({ base, head: plan.head, steps: [{ ...keep[0], action: 'drop' }, ...keep.slice(1)] })).rejects.toThrow(/Commit or stash/);
    repo.git(['checkout', '-q', '--', `${DIR}/a [1].txt`]);
    repo.git(['checkout', '-q', '--detach']);
    await expect(workspace.rewritePlan({ base })).rejects.toThrow(/Switch to a branch/);
    expect(repo.git(['rev-parse', 'HEAD'])).toBe(plan.head);
  });

  it('refuses history that contains merge commits', async () => {
    const { repo, base } = stack();
    repo.git(['checkout', '-q', '-b', 'side', 'HEAD~1']);
    repo.write('side.txt', 'side\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'feat: side']);
    repo.git(['checkout', '-q', 'main']);
    repo.git(['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
    await expect((await workspaceFor(repo)).rewritePlan({ base })).rejects.toThrow(/merge commits/);
  });
});
