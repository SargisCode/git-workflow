import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(dir) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env });
}

function commitFile(repo, file, text, message) {
  writeFileSync(path.join(repo.dir, file), text);
  repo.git(['add', '--', file]);
  repo.git(['commit', '-q', '-m', message]);
}

const log = (repo, ref, count) => repo.git(['log', `-${count}`, '--format=%s', ref]).trim().split('\n');
const contains = (repo, ancestor, descendant) => {
  try {
    repo.git(['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
};

async function buildStack() {
  const repo = createRepo();
  const workspace = await workspaceFor(repo.dir);
  await workspace.createBranch({ name: 'feat-1', from: 'main', stack: true });
  commitFile(repo, 'one.txt', 'one\n', 'feat: one');
  await workspace.createBranch({ name: 'feat-2', from: 'feat-1', stack: true });
  commitFile(repo, 'two.txt', 'two\n', 'feat: two');
  await workspace.createBranch({ name: 'feat-3', from: 'feat-2', stack: true });
  commitFile(repo, 'three.txt', 'three\n', 'feat: three');
  return { repo, workspace };
}

describe('stacked branches', () => {
  it('records the stack and refuses loops', async () => {
    const { repo, workspace } = await buildStack();
    const { members } = await workspace.stacks();
    expect(members.map(({ branch, parent, base }) => [branch, parent, base])).toEqual(
      expect.arrayContaining([
        ['feat-1', 'main', 'main'],
        ['feat-2', 'feat-1', 'main'],
        ['feat-3', 'feat-2', 'main'],
      ]),
    );
    expect(repo.git(['config', '--get', 'branch.feat-2.gwParent']).trim()).toBe('feat-1');
    await expect(workspace.stackSet({ branch: 'feat-1', parent: 'feat-3' })).rejects.toThrow('would make a loop');
    await expect(workspace.stackSet({ branch: 'feat-1', parent: 'feat-1' })).rejects.toThrow('cannot be stacked on itself');
    await expect(workspace.stackPlan({ branch: 'other' })).rejects.toThrow('is not part of a stack');
  });

  it('restacks every branch in order after a lower branch changes', async () => {
    const { repo, workspace } = await buildStack();
    repo.git(['switch', '-q', 'feat-1']);
    commitFile(repo, 'one.txt', 'one, reviewed\n', 'fix: review feedback');
    repo.git(['switch', '-q', 'main']);
    commitFile(repo, 'main.txt', 'main moves\n', 'chore: main moves');

    const plan = await workspace.stackPlan({ branch: 'feat-3' });
    expect(plan.steps.map((step) => [step.branch, step.upToDate, step.commits, step.conflicts.length])).toEqual([
      ['feat-1', false, 2, 0],
      ['feat-2', false, 1, 0],
      ['feat-3', false, 1, 0],
    ]);

    const result = await workspace.stackRestack({ branch: 'feat-3' });
    expect(result.ok).toBe(true);
    expect(result.moved.map((entry) => entry.branch)).toEqual(['feat-1', 'feat-2', 'feat-3']);
    expect(result.backups).toHaveLength(3);
    expect(repo.git(['branch', '--show-current']).trim()).toBe('main');
    expect(log(repo, 'feat-3', 6)).toEqual(['feat: three', 'feat: two', 'fix: review feedback', 'feat: one', 'chore: main moves', 'chore: initial commit']);
    expect(contains(repo, 'feat-1', 'feat-2')).toBe(true);
    expect(contains(repo, 'feat-2', 'feat-3')).toBe(true);
    expect((await workspace.stackRestack({ branch: 'feat-1' })).lines[0].text).toBe('The stack is already up to date.');
  });

  it('moves children onto main when their parent was squash-merged', async () => {
    const { repo, workspace } = await buildStack();
    repo.git(['switch', '-q', 'main']);
    repo.git(['merge', '-q', '--squash', 'feat-1']);
    repo.git(['commit', '-q', '-m', 'feat: one (squashed)']);

    const plan = await workspace.stackPlan({ branch: 'feat-2' });
    const step = plan.steps.find((entry) => entry.branch === 'feat-2');
    expect(step).toMatchObject({ reason: 'merged', newParent: 'main', commits: 1 });

    await workspace.stackRestack({ branch: 'feat-2' });
    expect(log(repo, 'feat-3', 4)).toEqual(['feat: three', 'feat: two', 'feat: one (squashed)', 'chore: initial commit']);
    expect(repo.git(['config', '--get', 'branch.feat-2.gwParent']).trim()).toBe('main');
  });

  it('stops on a conflict in the middle, and continues with the rest afterwards', async () => {
    const { repo, workspace } = await buildStack();
    repo.git(['switch', '-q', 'feat-1']);
    commitFile(repo, 'two.txt', 'one changes two\n', 'feat: one touches two');
    repo.git(['switch', '-q', 'feat-3']);

    const plan = await workspace.stackPlan();
    expect(plan.steps.find((entry) => entry.branch === 'feat-2').conflicts).toEqual(['two.txt']);
    const stopped = await workspace.stackRestack();
    expect(stopped).toMatchObject({ ok: false, stopped: { branch: 'feat-2' }, remaining: ['feat-3'] });
    expect(stopped.conflicts.files.map((file) => file.path)).toEqual(['two.txt']);

    await workspace.resolveConflict({ path: 'two.txt', take: 'incoming' });
    await workspace.continueOperation();
    const rest = await workspace.stackRestack({ branch: 'feat-3' });
    expect(rest.moved.map((entry) => entry.branch)).toEqual(['feat-3']);
    expect(contains(repo, 'feat-2', 'feat-3')).toBe(true);
    expect(contains(repo, 'feat-1', 'feat-2')).toBe(true);
  });

  it('refuses to restack with uncommitted changes and force-pushes published branches with a lease', async () => {
    const remote = createRemote();
    const { repo, workspace } = await buildStack();
    repo.git(['remote', 'add', 'origin', remote]);
    for (const name of ['main', 'feat-1', 'feat-2']) repo.git(['push', '-q', '-u', 'origin', name]);
    repo.git(['switch', '-q', 'main']);
    commitFile(repo, 'main.txt', 'main\n', 'chore: main moves');
    repo.git(['push', '-q', 'origin', 'main']);
    repo.git(['switch', '-q', 'feat-1']);
    writeFileSync(path.join(repo.dir, 'one.txt'), 'dirty');
    await expect(workspace.stackRestack()).rejects.toThrow('Commit or stash your changes before restacking.');
    repo.git(['checkout', '--', 'one.txt']);

    const plan = await workspace.stackPlan();
    expect(plan.needsForce).toEqual(['feat-1', 'feat-2']);
    await workspace.stackRestack();
    const pushed = await workspace.stackPush({ branches: ['feat-1', 'feat-2', 'feat-3'] });
    expect(pushed.results.map((entry) => [entry.branch, entry.pushed])).toEqual([
      ['feat-1', true],
      ['feat-2', true],
      ['feat-3', false],
    ]);
    expect(git(remote, ['rev-parse', 'feat-2']).trim()).toBe(repo.git(['rev-parse', 'feat-2']).trim());
  });
});
