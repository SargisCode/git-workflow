import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findAllOnPath, GitClient, resolveGitBinary } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import {
  cleanupTemp,
  createRemote,
  createRepo,
  run,
  scriptedUi,
  tempDir,
} from '../helpers/repo.js';

afterEach(cleanupTemp);

describe('repository detection', () => {
  it('finds the root (with spaces in its path) from a nested directory', async () => {
    const repo = createRepo();
    mkdirSync(path.join(repo.dir, 'backend/src/deep'), { recursive: true });

    const found = await Repository.open(new GitClient({ cwd: path.join(repo.dir, 'backend/src/deep') }));

    expect(found.root).toBe(repo.dir);
    expect(found.root).toContain(' ');
    expect(found.prefix).toBe('backend/src/deep/');
  });

  it('supports linked worktrees with their own index', async () => {
    const repo = createRepo();
    const worktree = path.join(tempDir('gw-wt-'), 'linked tree');
    repo.git(['worktree', 'add', '-q', '-b', 'feature/wt', worktree]);
    writeFileSync(path.join(worktree, 'backend/server.js'), 'in worktree\n');

    const result = await run('add', {}, {
      cwd: worktree,
      ui: scriptedUi({ selectArea: 'backend', confirmStaging: true }),
    });

    expect(result.code).toBe(0);
    expect(repo.staged()).toEqual([]);
    const opened = await Repository.open(new GitClient({ cwd: worktree }));
    expect(opened.root).toBe(worktree);
    expect(opened.gitDir).not.toBe(opened.commonDir);
  });

  it('treats a nested repository as its own repository', async () => {
    const repo = createRepo();
    const inner = path.join(repo.dir, 'frontend', 'nested');
    mkdirSync(inner);
    await createGitRepoAt(inner);

    const opened = await Repository.open(new GitClient({ cwd: inner }));

    expect(opened.root).toBe(inner);
  });

  it('fails clearly outside a repository, inside .git and in a bare repository', async () => {
    expect((await run('add', {}, { cwd: tempDir() })).code).toBe(128);

    const repo = createRepo();
    const insideGitDir = await run('commit', {}, { cwd: path.join(repo.dir, '.git') });
    expect(insideGitDir.code).toBe(1);
    expect(insideGitDir.output).toMatch(/working tree/);

    const bare = await run('push', {}, { cwd: createRemote() });
    expect(bare.code).not.toBe(0);
  });

  it('fails clearly when Git is missing', async () => {
    const repo = createRepo();
    const result = await run('commit', {}, {
      cwd: repo.dir,
      env: { ...process.env, PATH: tempDir('gw-empty-path-') },
    });
    expect(result.code).toBe(1);
    expect(result.output).toMatch(/Git executable "git" was not found/);
  });
});

describe('Git executable resolution', () => {
  it('resolves to an absolute path and ignores relative PATH entries', () => {
    const dir = tempDir('gw-bin-');
    const windows = process.platform === 'win32';
    const fake = path.join(dir, windows ? 'git.cmd' : 'git');
    writeFileSync(fake, windows ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
    chmodSync(fake, 0o755);
    const env = (entries) => ({ PATH: entries.join(path.delimiter), PATHEXT: '.CMD' });

    expect(resolveGitBinary(env(['.', 'bin', dir]))).toBe(fake);
    expect(resolveGitBinary(env(['.']))).toBeNull();
    expect(resolveGitBinary({ ...env([dir]), GIT_WORKFLOW_GIT_BINARY: '/opt/git' })).toBe('/opt/git');
    expect(findAllOnPath('git', env([dir, dir]))).toEqual([fake]);
  });
});

function createGitRepoAt(dir) {
  return new GitClient({ cwd: dir }).run(['init', '-q']);
}
