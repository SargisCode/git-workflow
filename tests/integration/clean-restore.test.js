import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { POSIX_MODES, cleanupTemp, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

function fakeTrash() {
  const bin = tempDir();
  const moved = [];
  const trash = async (full) => {
    moved.push(full);
    renameSync(full, path.join(bin, `${moved.length}-${path.basename(full)}`));
  };
  return { trash, moved, bin };
}

async function workspaceFor(dir, options = {}) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env, ...options });
}

function write(repo, file, text) {
  const full = path.join(repo.dir, ...file.split('/'));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
}

const exists = (repo, file) => existsSync(path.join(repo.dir, ...file.split('/')));
const paths = (list) => list.map((entry) => entry.path);
const pick = (preview, ...wanted) => [...preview.untracked, ...preview.ignored].filter((entry) => wanted.includes(entry.path)).map(({ path: p, fingerprint }) => ({ path: p, fingerprint }));

function messyRepo() {
  const repo = createRepo();
  write(repo, '.gitignore', 'build/\n*.log\n');
  repo.git(['add', '.gitignore']);
  repo.git(['commit', '-q', '-m', 'chore: ignore']);
  write(repo, 'notes ñ.txt', 'scratch\n');
  write(repo, 'drafts/a b.md', 'a\n');
  write(repo, 'drafts/[x] {y}.md', 'x\n');
  write(repo, 'build/out.js', 'out\n');
  write(repo, 'debug.log', 'log\n');
  write(repo, 'mixed/keep.txt', 'keep\n');
  write(repo, 'mixed/trace.log', 'trace\n');
  const nested = path.join(repo.dir, 'vendor', 'lib');
  mkdirSync(nested, { recursive: true });
  git(nested, ['init', '-q']);
  writeFileSync(path.join(nested, 'own.txt'), 'nested\n');
  write(repo, 'vendor/readme.txt', 'vendor\n');
  return repo;
}

describe('cleaning untracked files', () => {
  it('lists untracked and ignored items separately and protects nested repositories', async () => {
    const repo = messyRepo();
    const preview = await (await workspaceFor(repo.dir)).cleanPreview();
    expect(paths(preview.untracked)).toEqual(['drafts', 'mixed/keep.txt', 'notes ñ.txt', 'vendor/readme.txt']);
    expect(paths(preview.ignored)).toEqual(['build', 'debug.log', 'mixed/trace.log']);
    expect(paths(preview.protected)).toEqual(['vendor/lib']);
    expect(preview.untracked.find((entry) => entry.path === 'drafts')).toMatchObject({ kind: 'directory', files: 2 });
    expect(preview.trash).toBe(false);
  });

  it('moves only the confirmed items to the Trash', async () => {
    const repo = messyRepo();
    const { trash, moved } = fakeTrash();
    const workspace = await workspaceFor(repo.dir, { trash });
    const preview = await workspace.cleanPreview();
    const result = await workspace.clean({ entries: pick(preview, 'drafts', 'notes ñ.txt') });
    expect(result.moved).toEqual(['drafts', 'notes ñ.txt']);
    expect(moved).toHaveLength(2);
    expect(exists(repo, 'drafts')).toBe(false);
    expect(exists(repo, 'notes ñ.txt')).toBe(false);
    expect(exists(repo, 'mixed/keep.txt')).toBe(true);
    expect(exists(repo, 'mixed/trace.log')).toBe(true);
    expect(exists(repo, 'vendor/lib/own.txt')).toBe(true);
    expect(exists(repo, 'build/out.js')).toBe(true);
  });

  it('requires an explicit choice to remove ignored files', async () => {
    const repo = messyRepo();
    const { trash } = fakeTrash();
    const workspace = await workspaceFor(repo.dir, { trash });
    const preview = await workspace.cleanPreview();
    await expect(workspace.clean({ entries: pick(preview, 'build') })).rejects.toThrow(/is ignored/);
    expect(exists(repo, 'build/out.js')).toBe(true);
    await workspace.clean({ entries: pick(preview, 'build'), includeIgnored: true });
    expect(exists(repo, 'build')).toBe(false);
  });

  it('refuses when an item changed after the preview and removes nothing', async () => {
    const repo = messyRepo();
    const { trash, moved } = fakeTrash();
    const workspace = await workspaceFor(repo.dir, { trash });
    const preview = await workspace.cleanPreview();
    write(repo, 'drafts/new since preview.md', 'new\n');
    await expect(workspace.clean({ entries: pick(preview, 'notes ñ.txt', 'drafts') })).rejects.toThrow(/changed since the preview/);
    expect(moved).toEqual([]);
    expect(exists(repo, 'notes ñ.txt')).toBe(true);
    await expect(workspace.clean({ entries: [{ path: 'README.md', fingerprint: 'f:1:1' }] })).rejects.toThrow(/changed since the preview/);
    await expect(workspace.clean({ entries: [{ path: 'vendor/lib', fingerprint: 'x' }] })).rejects.toThrow(/changed since the preview/);
  });

  it('never deletes when the Trash is unavailable or fails', async () => {
    const repo = messyRepo();
    const without = await workspaceFor(repo.dir);
    const preview = await without.cleanPreview();
    await expect(without.clean({ entries: pick(preview, 'notes ñ.txt') })).rejects.toThrow(/Trash is not available/);
    expect(exists(repo, 'notes ñ.txt')).toBe(true);

    let calls = 0;
    const failing = await workspaceFor(repo.dir, {
      trash: async (full) => {
        calls += 1;
        if (calls === 2) throw new Error('Trash is full');
        renameSync(full, path.join(tempDir(), path.basename(full)));
      },
    });
    const again = await failing.cleanPreview();
    await expect(failing.clean({ entries: pick(again, 'drafts', 'notes ñ.txt', 'vendor/readme.txt') })).rejects.toThrow(/Moved 1 of 3 .*"notes ñ.txt" could not be moved to the Trash: Trash is full\. Nothing was deleted/);
    expect(exists(repo, 'drafts')).toBe(false);
    expect(exists(repo, 'notes ñ.txt')).toBe(true);
    expect(exists(repo, 'vendor/readme.txt')).toBe(true);
  });

  it('protects a repository nested inside an ignored folder', async () => {
    const repo = messyRepo();
    const dep = path.join(repo.dir, 'build', 'checkout');
    mkdirSync(dep, { recursive: true });
    git(dep, ['init', '-q']);
    const preview = await (await workspaceFor(repo.dir)).cleanPreview();
    expect(paths(preview.ignored)).toEqual(['build/out.js', 'debug.log', 'mixed/trace.log']);
    expect(paths(preview.protected)).toEqual(['build/checkout', 'vendor/lib']);
  });

  it.runIf(POSIX_MODES)('moves a symlink itself, never what it points to', async () => {
    const repo = messyRepo();
    const outside = tempDir();
    writeFileSync(path.join(outside, 'precious.txt'), 'keep\n');
    symlinkSync(outside, path.join(repo.dir, 'link to outside'));
    const { trash } = fakeTrash();
    const workspace = await workspaceFor(repo.dir, { trash });
    const preview = await workspace.cleanPreview();
    expect(preview.untracked.find((entry) => entry.path === 'link to outside')).toMatchObject({ kind: 'link', files: 1 });
    await workspace.clean({ entries: pick(preview, 'link to outside') });
    expect(readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('keep\n');
  });

  it('lists the files inside a folder before it is removed', async () => {
    const repo = messyRepo();
    const contents = await (await workspaceFor(repo.dir)).cleanContents({ path: 'drafts' });
    expect(contents).toEqual({ path: 'drafts', files: ['drafts/[x] {y}.md', 'drafts/a b.md'], truncated: false });
    await expect((await workspaceFor(repo.dir)).cleanContents({ path: '../outside' })).rejects.toThrow(/outside the repository/);
  });
});

function history() {
  const repo = createRepo();
  write(repo, 'src/app ñ.js', 'v1\n');
  write(repo, 'src/[glob].js', 'g1\n');
  write(repo, 'old.txt', 'old\n');
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '-m', 'feat: v1']);
  const first = repo.head();
  write(repo, 'src/app ñ.js', 'v2\n');
  write(repo, 'src/[glob].js', 'g2\n');
  repo.git(['rm', '-q', 'old.txt']);
  write(repo, 'added.txt', 'added\n');
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '-m', 'feat: v2']);
  return { repo, first };
}

describe('restoring files from a commit', () => {
  it('previews what changes and which uncommitted work would be lost', async () => {
    const { repo, first } = history();
    write(repo, 'src/app ñ.js', 'local edit\n');
    const workspace = await workspaceFor(repo.dir);
    const preview = await workspace.restorePreview({ sha: first, paths: ['src/app ñ.js', 'src/[glob].js', 'old.txt', 'added.txt', 'README.md'], target: 'worktree' });
    const byPath = Object.fromEntries(preview.files.map((file) => [file.path, file]));
    expect(byPath['src/app ñ.js']).toMatchObject({ change: 'update', uncommitted: true, unstaged: true });
    expect(byPath['src/[glob].js']).toMatchObject({ change: 'update', uncommitted: false });
    expect(byPath['old.txt']).toMatchObject({ change: 'create', inSource: true });
    expect(byPath['added.txt']).toMatchObject({ change: 'remove', inSource: false });
    expect(byPath['README.md']).toMatchObject({ change: 'same' });
    const diff = await workspace.restoreDiff({ sha: first, path: 'src/app ñ.js' });
    expect(diff.text).toContain('-local edit');
    expect(diff.text).toContain('+v1');
  });

  it('restores the working tree only, with literal file names, leaving the staging area alone', async () => {
    const { repo, first } = history();
    const workspace = await workspaceFor(repo.dir);
    const result = await workspace.restore({ sha: first, paths: ['src/[glob].js', 'old.txt'], target: 'worktree' });
    expect(result.restored).toEqual(['src/[glob].js', 'old.txt']);
    expect(repo.read('src/[glob].js')).toBe('g1\n');
    expect(repo.read('old.txt')).toBe('old\n');
    expect(repo.read('src/app ñ.js')).toBe('v2\n');
    expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('');
  });

  it('restores the staging area or both', async () => {
    const { repo, first } = history();
    const workspace = await workspaceFor(repo.dir);
    await workspace.restore({ sha: first, paths: ['src/app ñ.js'], target: 'index' });
    expect(repo.git(['show', ':src/app ñ.js']).trim()).toBe('v1');
    expect(repo.read('src/app ñ.js')).toBe('v2\n');
    await workspace.restore({ sha: first, paths: ['src/[glob].js'], target: 'both' });
    expect(repo.git(['show', ':src/[glob].js']).trim()).toBe('g1');
    expect(repo.read('src/[glob].js')).toBe('g1\n');
  });

  it('refuses to overwrite uncommitted changes the user has not reviewed', async () => {
    const { repo, first } = history();
    write(repo, 'src/app ñ.js', 'precious\n');
    const workspace = await workspaceFor(repo.dir);
    await expect(workspace.restore({ sha: first, paths: ['src/app ñ.js'], target: 'worktree' })).rejects.toThrow(/not reviewed/);
    expect(repo.read('src/app ñ.js')).toBe('precious\n');
    await workspace.restore({ sha: first, paths: ['src/app ñ.js'], target: 'worktree', acknowledged: ['src/app ñ.js'] });
    expect(repo.read('src/app ñ.js')).toBe('v1\n');
  });

  it('treats an untracked file in the way as uncommitted work', async () => {
    const { repo, first } = history();
    write(repo, 'old.txt', 'mine, untracked\n');
    const preview = await (await workspaceFor(repo.dir)).restorePreview({ sha: first, paths: ['old.txt'], target: 'worktree' });
    expect(preview.files[0]).toMatchObject({ change: 'update', uncommitted: true, untracked: true });
  });

  it('does nothing when the files already match', async () => {
    const { repo } = history();
    const result = await (await workspaceFor(repo.dir)).restore({ sha: repo.head(), paths: ['src/app ñ.js'], target: 'both' });
    expect(result.restored).toEqual([]);
    expect(result.lines[0].text).toMatch(/Nothing to restore/);
  });

  it('validates the commit, the target and the paths', async () => {
    const { repo, first } = history();
    const workspace = await workspaceFor(repo.dir);
    await expect(workspace.restorePreview({ sha: 'HEAD', paths: ['old.txt'] })).rejects.toThrow(/Choose a commit/);
    await expect(workspace.restorePreview({ sha: first, paths: ['old.txt'], target: 'all' })).rejects.toThrow(/working tree, the staging area, or both/);
    await expect(workspace.restorePreview({ sha: first, paths: ['../x'] })).rejects.toThrow(/relative to the repository root/);
    await expect(workspace.restorePreview({ sha: first, paths: [] })).rejects.toThrow(/Choose the files/);
    expect(readFileSync(path.join(repo.dir, 'added.txt'), 'utf8')).toBe('added\n');
  });
});
