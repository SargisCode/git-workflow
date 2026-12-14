import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const FILE = 'src ñ/app [main].js';

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

function history(count, broken) {
  const repo = createRepo();
  const shas = [repo.git(['rev-parse', 'HEAD'])];
  for (let index = 1; index <= count; index += 1) {
    repo.write(FILE, `export const step = ${index};\nexport const works = ${index < broken};\n`);
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', `feat: step ${index}`]);
    shas.push(repo.git(['rev-parse', 'HEAD']));
  }
  return { repo, shas };
}

const works = (repo) => readFileSync(path.join(repo.dir, FILE), 'utf8').includes('works = true');

describe('bisect', () => {
  it('finds the first bad commit and returns to the branch', async () => {
    const { repo, shas } = history(9, 6);
    const workspace = await workspaceFor(repo);
    expect((await workspace.bisectStatus()).active).toBe(false);
    let { status } = await workspace.bisectStart({ bad: 'HEAD', good: shas[1] });
    expect(status.active).toBe(true);
    expect(status.startedFrom).toBe('main');
    expect(status.steps).toBeGreaterThan(0);
    expect((await workspace.state()).repository.bisecting).toBe(true);
    let rounds = 0;
    while (!status.culprit && rounds < 10) {
      ({ status } = await workspace.bisectMark({ verdict: works(repo) ? 'good' : 'bad', commit: status.current.sha }));
      rounds += 1;
    }
    expect(status.culprit.sha).toBe(shas[6]);
    expect(status.culprit.subject).toBe('feat: step 6');
    expect(rounds).toBeLessThanOrEqual(4);
    expect(status.log.some((line) => line.startsWith('git bisect bad'))).toBe(true);
    await workspace.bisectReset();
    expect((await workspace.bisectStatus()).active).toBe(false);
    expect(repo.git(['branch', '--show-current'])).toBe('main');
    expect(repo.git(['rev-parse', 'HEAD'])).toBe(shas[9]);
  });

  it('reports when only skipped commits are left', async () => {
    const { repo, shas } = history(3, 2);
    const workspace = await workspaceFor(repo);
    let { status } = await workspace.bisectStart({ bad: shas[3], good: shas[1] });
    while (!status.culprit && !status.suspects.length) {
      ({ status } = await workspace.bisectMark({ verdict: 'skip', commit: status.current.sha }));
    }
    expect(status.culprit).toBeNull();
    expect(status.suspects.map((commit) => commit.sha)).toEqual(expect.arrayContaining([shas[2], shas[3]]));
    await workspace.bisectReset();
  });

  it('refuses unsafe or invalid requests', async () => {
    const { repo, shas } = history(4, 3);
    const workspace = await workspaceFor(repo);
    await expect(workspace.bisectStart({ bad: shas[1], good: shas[4] })).rejects.toThrow(/older commit/);
    await expect(workspace.bisectStart({ bad: 'HEAD', good: 'HEAD' })).rejects.toThrow(/different/);
    await expect(workspace.bisectStart({ bad: 'HEAD', good: '--output=x' })).rejects.toThrow(/exist/);
    await expect(workspace.bisectMark({ verdict: 'good', commit: shas[1] })).rejects.toThrow(/No bisect/);
    repo.write(FILE, 'edited\n');
    await expect(workspace.bisectStart({ bad: 'HEAD', good: shas[1] })).rejects.toThrow(/Commit or stash/);
    repo.git(['checkout', '-q', '--', FILE]);
    const { status } = await workspace.bisectStart({ bad: 'HEAD', good: shas[1] });
    await expect(workspace.bisectStart({ bad: 'HEAD', good: shas[1] })).rejects.toThrow(/already running/);
    await expect(workspace.bisectMark({ verdict: 'maybe', commit: status.current.sha })).rejects.toThrow(/good, bad or skip/);
    await expect(workspace.bisectMark({ verdict: 'good', commit: shas[4] === status.current.sha ? shas[1] : shas[4] })).rejects.toThrow(/changed since/);
    repo.write(FILE, 'edited\n');
    await expect(workspace.bisectMark({ verdict: 'good', commit: status.current.sha })).rejects.toThrow(/Undo or stash/);
    expect((await workspace.bisectStatus()).current.sha).toBe(status.current.sha);
    repo.git(['checkout', '-q', '--', FILE]);
    await workspace.bisectReset();
    expect(repo.git(['branch', '--show-current'])).toBe('main');
  });
});
