import { existsSync } from 'node:fs';
import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/schema.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { SelectionStore, STATE_VERSION } from '../../src/state/manager.js';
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
const open = (dir) => Repository.open(new GitClient({ cwd: dir }));

async function freshState(repo, overrides = {}) {
  const handle = await open(repo.dir);
  const state = SelectionStore.create({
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

    new SelectionStore(handle).save(state);

    expect(new SelectionStore(handle).load()).toEqual({ status: 'ok', state });
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo))).toMatchObject({
      valid: true,
      scope: 'backend',
    });
  });

  it('stores the file outside the repository with owner-only permissions', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);

    new SelectionStore(handle).save(state);

    const file = new SelectionStore(handle).file;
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

    expect(new SelectionStore(main).file).not.toBe(new SelectionStore(other).file);
    expect(main.id).not.toBe(other.id);
  });

  it('clears the state, and clearing twice is harmless', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    new SelectionStore(handle).save(state);

    new SelectionStore(handle).clear();
    new SelectionStore(handle).clear();

    expect(new SelectionStore(handle).load()).toEqual({ status: 'missing' });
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
    new SelectionStore(handleA).save(state);
    const handleB = await open(b.dir);
    mkdirSync(path.dirname(new SelectionStore(handleB).file), { recursive: true });
    copyFileSync(new SelectionStore(handleA).file, new SelectionStore(handleB).file); // e.g. a copied .git directory

    const verdict = validateState(new SelectionStore(handleB).load(), context(handleB, b, { head: state.head }));

    expect(verdict).toMatchObject({ valid: false, reason: 'repository' });
  });

  it('rejects state from another branch', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    new SelectionStore(handle).save(state);

    expect(
      validateState(new SelectionStore(handle).load(), context(handle, repo, { branch: 'feature/x' })),
    ).toMatchObject({ valid: false, reason: 'branch' });
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo, { branch: null }))).toMatchObject(
      { valid: false, reason: 'branch' },
    );
  });

  it('rejects state when HEAD moved (a commit was made outside the workflow)', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    new SelectionStore(handle).save(state);
    repo.write('docs/guide.md', 'native commit\n');
    repo.git(['commit', '-qam', 'docs: native']);

    const verdict = validateState(new SelectionStore(handle).load(), context(handle, repo));

    expect(verdict).toMatchObject({ valid: false, reason: 'head' });
  });

  it('rejects stale (expired) state and state from the future', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    new SelectionStore(handle).save({ ...state, createdAt: new Date(Date.now() - 25 * 3600_000).toISOString() });
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'expired',
    });

    new SelectionStore(handle).save({ ...state, createdAt: new Date(Date.now() + 3 * 3600_000).toISOString() });
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'expired',
    });
  });

  it('honours a custom ttlHours', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    new SelectionStore(handle).save({ ...state, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() });
    const shortTtl = validateConfig({ ...DEFAULT_CONFIG, state: { ttlHours: 1 } });

    expect(
      validateState(new SelectionStore(handle).load(), context(handle, repo, { config: shortTtl })),
    ).toMatchObject({ reason: 'expired' });
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo))).toMatchObject({ valid: true });
  });

  it('rejects corrupt, foreign-version and malformed state', async () => {
    const repo = createRepo();
    const handle = await open(repo.dir);
    mkdirSync(path.dirname(new SelectionStore(handle).file), { recursive: true });

    writeFileSync(new SelectionStore(handle).file, '{ not json');
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'corrupt',
    });

    writeFileSync(new SelectionStore(handle).file, JSON.stringify({ version: STATE_VERSION + 1 }));
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'version',
    });

    writeFileSync(new SelectionStore(handle).file, '[]');
    expect(validateState(new SelectionStore(handle).load(), context(handle, repo))).toMatchObject({
      valid: false,
      reason: 'corrupt',
    });
  });

  it('rejects an area that was removed from the configuration and follows scope edits', async () => {
    const repo = createRepo();
    const { handle, state } = await freshState(repo);
    new SelectionStore(handle).save(state);

    const removed = validateConfig({ areas: { frontend: { paths: ['frontend/'] } } });
    expect(
      validateState(new SelectionStore(handle).load(), context(handle, repo, { config: removed })),
    ).toMatchObject({ valid: false, reason: 'area' });

    const renamedScope = validateConfig({
      areas: { backend: { paths: ['backend/'], scope: 'api' } },
    });
    expect(
      validateState(new SelectionStore(handle).load(), context(handle, repo, { config: renamedScope })),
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
