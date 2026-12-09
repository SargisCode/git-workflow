import { existsSync } from 'node:fs';
import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/schema.js';
import { createGit } from '../../src/git/executor.js';
import { openRepository } from '../../src/git/repository.js';
import {
  STATE_VERSION,
  clearState,
  createState,
  loadState,
  saveState,
  statePath,
} from '../../src/state/manager.js';
import { validateState } from '../../src/state/validator.js';
import {
  DEFAULT_CONFIG,
  cleanupTemp,
  createRepo,
  run,
  scriptedUi,
  tempDir,
} from '../helpers/repo.js';

afterEach(cleanupTemp);

const config = validateConfig(DEFAULT_CONFIG);
const open = (dir) => openRepository(createGit({ cwd: dir }));

async function freshState(repo, overrides = {}) {
  const handle = await open(repo.dir);
  const state = createState({
    repositoryId: handle.id,
    branch: 'main',
    head: repo.head(),
    area: 'backend',
    scope: 'backend',
    fileCount: 1,
    ...overrides,
  });
  return { handle, state };
}

const context = (handle, repo, extra = {}) => ({
  repositoryId: handle.id,
  branch: 'main',
  head: repo.head(),
  config,
  ...extra,
});

describe('state persistence', () => {
  it('saves and loads the selected area and scope', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);

    saveState(handle, state);

    expect(loadState(handle)).toEqual({ status: 'ok', state });
    expect(validateState(loadState(handle), context(handle, repo))).toMatchObject({
      valid: true,
      scope: 'backend',
    });
  });

  it('stores the file outside the repository with owner-only permissions', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);

    saveState(handle, state);

    const file = statePath(handle);
    expect(file).toBe(
      path.join(process.env.HOME, '.git-workflow', 'state', `${handle.id}.json`),
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(repo.git(['status', '--porcelain', '--ignored'])).toBe('');
    expect(existsSync(path.join(repo.dir, '.git', 'git-workflow'))).toBe(false);
  });

  it('stores no sensitive data, only the documented fields', async () => {
    const repo = createRepo();
    await run(['add', '.', '--area', 'all', '--yes'], { cwd: repo.dir });
    repo.write('backend/server.js', 'x\n');
    await run(['add', '.', '--area', 'backend', '--yes'], { cwd: repo.dir });

    expect(Object.keys(repo.readState()).sort()).toEqual(
      [
        'area',
        'branch',
        'createdAt',
        'fileCount',
        'head',
        'repositoryId',
        'scope',
        'version',
      ].sort(),
    );
  });

  it('keeps a separate state per worktree', async () => {
    const repo = createRepo();
    const worktree = path.join(tempDir('gw-wt-'), 'wt');
    repo.git(['worktree', 'add', '-q', '-b', 'feature', worktree]);

    const main = await open(repo.dir);
    const other = await open(worktree);

    expect(statePath(main)).not.toBe(statePath(other));
    expect(main.id).not.toBe(other.id);
  });

  it('clears the state, and clearing twice is harmless', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    saveState(handle, state);

    clearState(handle);
    clearState(handle);

    expect(loadState(handle)).toEqual({ status: 'missing' });
  });

  it('is cleared by a successful commit and kept by a cancelled one', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', 'x\n');
    await run(['add', '.'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectArea: 'backend', confirmStaging: true }),
    });

    await run(['commit'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectCommitType: 'fix', inputDescription: 'x', confirmCommit: 'no' }),
    });
    expect(repo.readState()).not.toBeNull();

    await run(['commit'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectCommitType: 'fix', inputDescription: 'x', confirmCommit: 'yes' }),
    });
    expect(repo.readState()).toBeNull();
  });
});

describe('state validation', () => {
  it('rejects state that belongs to another repository', async () => {
    const a = createRepo();
    const b = createRepo();
    const { handle: handleA, state } = await freshState(a);
    saveState(handleA, state);
    const handleB = await open(b.dir);
    mkdirSync(path.dirname(statePath(handleB)), { recursive: true });
    copyFileSync(statePath(handleA), statePath(handleB)); // e.g. a copied .git directory

    const verdict = validateState(loadState(handleB), context(handleB, b, { head: state.head }));

    expect(verdict).toMatchObject({ valid: false, reason: 'repository' });
  });

  it('rejects state from another branch', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    saveState(handle, state);

    expect(
      validateState(loadState(handle), context(handle, repo, { branch: 'feature/x' })),
    ).toMatchObject({ valid: false, reason: 'branch' });
    expect(validateState(loadState(handle), context(handle, repo, { branch: null }))).toMatchObject(
      { valid: false, reason: 'branch' },
    );
  });

  it('rejects state when HEAD moved (a commit was made outside the workflow)', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    saveState(handle, state);
    repo.write('docs/guide.md', 'native commit\n');
    repo.git(['commit', '-qam', 'docs: native']);

    const verdict = validateState(loadState(handle), context(handle, repo));

    expect(verdict).toMatchObject({ valid: false, reason: 'head' });
  });

  it('rejects stale (expired) state and state from the future', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    saveState(handle, { ...state, createdAt: new Date(Date.now() - 25 * 3600_000).toISOString() });
    expect(validateState(loadState(handle), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'expired',
    });

    saveState(handle, { ...state, createdAt: new Date(Date.now() + 3 * 3600_000).toISOString() });
    expect(validateState(loadState(handle), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'expired',
    });
  });

  it('honours a custom ttlHours', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    saveState(handle, { ...state, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() });
    const shortTtl = validateConfig({ ...DEFAULT_CONFIG, state: { ttlHours: 1 } });

    expect(
      validateState(loadState(handle), context(handle, repo, { config: shortTtl })),
    ).toMatchObject({ reason: 'expired' });
    expect(validateState(loadState(handle), context(handle, repo))).toMatchObject({ valid: true });
  });

  it('rejects corrupt, foreign-version and malformed state', async () => {
    const repo = createRepo();
    const handle = await open(repo.dir);
    mkdirSync(path.dirname(statePath(handle)), { recursive: true });

    writeFileSync(statePath(handle), '{ not json');
    expect(validateState(loadState(handle), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'corrupt',
    });

    writeFileSync(statePath(handle), JSON.stringify({ version: STATE_VERSION + 1 }));
    expect(validateState(loadState(handle), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'version',
    });

    writeFileSync(statePath(handle), '[]');
    expect(validateState(loadState(handle), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'corrupt',
    });
  });

  it('rejects an area that was removed from the configuration and follows scope edits', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    saveState(handle, state);

    const removed = validateConfig({ areas: { frontend: { paths: ['frontend/'] } } });
    expect(
      validateState(loadState(handle), context(handle, repo, { config: removed })),
    ).toMatchObject({ valid: false, reason: 'area' });

    const renamedScope = validateConfig({
      areas: { backend: { paths: ['backend/'], scope: 'api' } },
    });
    expect(
      validateState(loadState(handle), context(handle, repo, { config: renamedScope })),
    ).toMatchObject({ valid: true, scope: 'api' });
  });

  it('ignores corrupt state: the scope still comes from the index', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', 'x\n');
    await run(['add', '.', '--area', 'backend', '--yes'], { cwd: repo.dir });
    writeFileSync(repo.statePath(), 'garbage');
    const ui = scriptedUi({ selectCommitType: 'fix', inputDescription: 'x', confirmCommit: 'yes' });

    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(result.output).toContain('Previous "git add ." selection not used');
    expect(repo.lastMessage()).toBe('fix(backend): x');
  });

  it('is shown by "git-workflow status"', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', 'x\n');
    await run(['add', '.', '--area', 'backend', '--yes'], { cwd: repo.dir });

    const status = await run(['status'], { cwd: repo.dir });

    expect(status.output).toContain('Last "git add ." selection: backend');
  });
});
