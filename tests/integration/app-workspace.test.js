import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, DEFAULT_CONFIG } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

describe('AppWorkspace: shared index', () => {
  it('shows changes per component, stages, unstages and commits through the workflow', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'export const app = 2;\n');
    repo.write('backend/server.js', 'export const server = 2;\n');
    repo.write('frontend/new.js', 'new\n');
    const workspace = await workspaceFor(repo);

    const state = await workspace.state();
    expect(state.repository).toMatchObject({ branch: 'main', registered: true, stagingMode: 'shared' });
    const byPath = Object.fromEntries(state.files.map((file) => [file.path, file]));
    expect(byPath['frontend/app.js']).toMatchObject({ areas: ['frontend'], unstaged: true, staged: false, change: 'modified' });
    expect(byPath['frontend/new.js']).toMatchObject({ kind: 'untracked', change: 'new' });

    expect((await workspace.diff({ kind: 'worktree', path: 'frontend/app.js' })).text).toContain('+export const app = 2;');
    expect((await workspace.diff({ kind: 'worktree', path: 'frontend/new.js' })).text).toContain('+new');

    expect((await workspace.stage({ paths: ['frontend/app.js', 'frontend/new.js'] })).ok).toBe(true);
    expect(repo.staged()).toEqual(['A\tfrontend/new.js', 'M\tfrontend/app.js']);
    expect((await workspace.unstage({ paths: ['frontend/new.js'] })).ok).toBe(true);
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);

    expect((await workspace.state()).staging.suggestion.scope).toBe('frontend');
    expect((await workspace.commit({ type: 'feat', description: 'bump the app' })).ok).toBe(true);
    expect(repo.lastMessage()).toBe('feat(frontend): bump the app');
    expect(repo.git(['status', '--porcelain'])).toContain('backend/server.js');
  });

  it('reports workflow refusals with their messages', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    const result = await workspace.commit({ type: 'feat', description: 'nothing staged' });
    expect(result.ok).toBe(false);
    expect(result.lines.map((line) => line.text).join('\n')).toContain('Nothing to commit');
    await expect(workspace.stage({ paths: ['/etc/passwd'] })).rejects.toThrow('relative');
  });

  it('commits one component of a mixed index by area', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'x\n');
    repo.write('backend/server.js', 'y\n');
    repo.git(['add', 'frontend', 'backend']);
    const workspace = await workspaceFor(repo);
    expect((await workspace.state()).staging.components.map((component) => component.name)).toEqual(['frontend', 'backend']);
    expect((await workspace.commit({ type: 'fix', description: 'only backend', area: 'backend' })).ok).toBe(true);
    expect(repo.lastMessage()).toBe('fix(backend): only backend');
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
  });
});

describe('AppWorkspace: isolated staging and push', () => {
  const ISOLATED = { ...DEFAULT_CONFIG, staging: { mode: 'isolated' } };

  it('stages into component areas and commits one area', async () => {
    const repo = createRepo({ config: ISOLATED });
    repo.write('frontend/app.js', 'x\n');
    repo.write('backend/server.js', 'y\n');
    const workspace = await workspaceFor(repo);
    expect((await workspace.stage({ paths: ['frontend/app.js', 'backend/server.js'] })).ok).toBe(true);
    const areas = Object.fromEntries((await workspace.state()).staging.areas.map((area) => [area.name, area.files.map((file) => file.path)]));
    expect(areas).toMatchObject({ frontend: ['frontend/app.js'], backend: ['backend/server.js'] });
    expect((await workspace.diff({ kind: 'area', area: 'backend' })).text).toContain('+y');
    expect((await workspace.commit({ type: 'feat', description: 'frontend only', area: 'frontend' })).ok).toBe(true);
    expect(repo.lastMessage()).toBe('feat(frontend): frontend only');
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD'])).toBe('frontend/app.js');
  });

  it('previews unpushed commits per component and pushes one component', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.write('frontend/app.js', 'x\n');
    repo.git(['commit', '-qam', 'feat(frontend): one']);
    repo.write('backend/server.js', 'y\n');
    repo.git(['commit', '-qam', 'fix(backend): two']);
    const workspace = await workspaceFor(repo);

    const { push } = await workspace.state();
    expect(push).toMatchObject({ available: true, destination: 'origin/main', ahead: 2, componentPush: true });
    expect(push.choices.map((choice) => choice.name)).toEqual(['frontend', 'backend']);
    expect((await workspace.push({ area: 'frontend' })).ok).toBe(true);
    expect(repo.git(['--git-dir', remote, 'log', '--format=%s', 'main']).split('\n')[0]).toBe('feat(frontend): one');
  });
});

describe('AppWorkspace: branches, history and stashes', () => {
  it('runs branch, stash and history actions with readable results', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    expect((await workspace.createBranch({ name: 'feature/x' })).lines[0].text).toBe('Created "feature/x" and switched to it.');
    expect((await workspace.switchBranch({ name: 'main' })).lines[0].text).toBe('Switched to "main".');
    expect((await workspace.branches()).local.map((branch) => branch.name)).toEqual(['feature/x', 'main']);
    await workspace.deleteBranch({ name: 'feature/x' });

    repo.write('docs/guide.md', 'draft\n');
    expect((await workspace.stashSave({ message: 'draft' })).ok).toBe(true);
    const [entry] = await workspace.stashes();
    expect((await workspace.stashDiff({ ref: entry.ref })).text).toContain('+draft');
    await workspace.stashPop({ ref: entry.ref });
    expect(repo.read('docs/guide.md')).toBe('draft\n');

    const { commits } = await workspace.log({ limit: 5 });
    const details = await workspace.commitDetails({ sha: commits[0].sha });
    expect(details.message).toBe('chore: initial commit');
    expect((await workspace.commitDiff({ sha: commits[0].sha, path: 'README.md' })).text).toContain('+# Demo');
  });
});
