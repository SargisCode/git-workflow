import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

describe('commit notes', () => {
  it('adds, edits and removes a note without changing the commit', async () => {
    const repo = createRepo();
    const sha = repo.git(['rev-parse', 'HEAD']);
    const workspace = await workspaceFor(repo);
    expect(await workspace.noteGet({ sha })).toEqual({ sha, note: null });
    await workspace.noteSet({ sha, text: 'Reviewed by Ana ñ\nTICKET-1' });
    expect((await workspace.noteGet({ sha })).note).toBe('Reviewed by Ana ñ\nTICKET-1');
    await workspace.noteSet({ sha, text: 'Replaced' });
    expect((await workspace.noteGet({ sha })).note).toBe('Replaced');
    expect(repo.git(['rev-parse', 'HEAD'])).toBe(sha);
    await workspace.noteRemove({ sha });
    expect((await workspace.noteGet({ sha })).note).toBeNull();
    await workspace.noteRemove({ sha });
  });

  it('refuses empty notes and bad commits', async () => {
    const repo = createRepo();
    const sha = repo.git(['rev-parse', 'HEAD']);
    const workspace = await workspaceFor(repo);
    await expect(workspace.noteSet({ sha, text: '   ' })).rejects.toThrow(/Write a note/);
    await expect(workspace.noteSet({ sha: 'HEAD', text: 'x' })).rejects.toThrow(/Choose a commit/);
    await expect(workspace.noteSet({ sha: '0'.repeat(40), text: 'x' })).rejects.toThrow();
  });
});

describe('archive export', () => {
  it('exports committed files only, with an optional top folder', async () => {
    const repo = createRepo();
    repo.write('docs ñ/read me.txt', 'hello\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'docs']);
    repo.write('docs ñ/read me.txt', 'uncommitted\n');
    const workspace = await workspaceFor(repo);
    const { name } = await workspace.archiveName({ ref: 'HEAD' });
    expect(name).toMatch(/-[0-9a-f]{7}$/);
    const out = tempDir('gw-archive ñ-');
    const destination = path.join(out, 'export.tar');
    const result = await workspace.exportArchive({ ref: 'HEAD', format: 'tar', destination, prefix: 'project' });
    expect(result.archive.bytes).toBeGreaterThan(0);
    const extract = path.join(out, 'x');
    mkdirSync(extract);
    execFileSync('tar', ['-xf', 'export.tar', '-C', 'x'], { cwd: out });
    expect(readFileSync(path.join(extract, 'project', 'docs ñ', 'read me.txt'), 'utf8')).toBe('hello\n');

    const zip = path.join(out, 'export.zip');
    await workspace.exportArchive({ ref: 'HEAD~1', format: 'zip', destination: zip });
    expect(readFileSync(zip).subarray(0, 2).toString()).toBe('PK');
  });

  it('refuses bad destinations, formats and refs', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    const out = tempDir('gw-archive-');
    await expect(workspace.exportArchive({ ref: 'HEAD', format: 'rar', destination: path.join(out, 'a.rar') })).rejects.toThrow(/ZIP, tar.gz or tar/);
    await expect(workspace.exportArchive({ ref: 'HEAD', format: 'zip', destination: 'relative.zip' })).rejects.toThrow(/where to save/);
    await expect(workspace.exportArchive({ ref: 'HEAD', format: 'zip', destination: path.join(out, 'a.tar') })).rejects.toThrow(/must end in \.zip/);
    await expect(workspace.exportArchive({ ref: 'HEAD', format: 'zip', destination: path.join(out, 'missing', 'a.zip') })).rejects.toThrow(/does not exist/);
    await expect(workspace.exportArchive({ ref: 'HEAD', format: 'zip', destination: path.join(repo.dir, 'inside.zip') })).rejects.toThrow(/outside the repository/);
    await expect(workspace.exportArchive({ ref: '--output=x', format: 'zip', destination: path.join(out, 'a.zip') })).rejects.toThrow(/branch, tag or commit/);
    await expect(workspace.exportArchive({ ref: 'HEAD', format: 'zip', destination: path.join(out, 'b.zip'), prefix: '../escape' })).rejects.toThrow(/simpler folder/);
    expect(existsSync(path.join(out, 'b.zip'))).toBe(false);
  });
});
