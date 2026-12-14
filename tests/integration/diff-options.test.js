import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

async function workspaceFor(dir) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env });
}

function spacedRepo() {
  const repo = createRepo();
  writeFileSync(path.join(repo.dir, 'code ñ.js'), 'if (a) {\n  run();\n}\n');
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '-m', 'feat: code']);
  writeFileSync(path.join(repo.dir, 'code ñ.js'), 'if (a) {\n      run();\n}\n');
  return repo;
}

describe('ignoring whitespace', () => {
  it('hides whitespace-only changes in the working tree, staging area, commits and stashes', async () => {
    const repo = spacedRepo();
    const workspace = await workspaceFor(repo.dir);
    expect((await workspace.diff({ path: 'code ñ.js', kind: 'worktree' })).text).toContain('+      run();');
    expect((await workspace.diff({ path: 'code ñ.js', kind: 'worktree', ignoreWhitespace: true })).text).toBe('');
    repo.git(['add', '-A']);
    expect((await workspace.diff({ path: 'code ñ.js', kind: 'staged', ignoreWhitespace: true })).text).toBe('');
    repo.git(['commit', '-q', '-m', 'style: indent']);
    const sha = repo.head();
    expect((await workspace.commitDiff({ sha })).text).toContain('run();');
    expect((await workspace.commitDiff({ sha, ignoreWhitespace: true })).text).not.toContain('run();');
    writeFileSync(path.join(repo.dir, 'code ñ.js'), 'if (a) {\n  run();\n}\n');
    repo.git(['stash', 'push', '-q']);
    expect((await workspace.stashDiff({ ref: 'stash@{0}', ignoreWhitespace: true })).text).not.toContain('run();');
  });
});

describe('reading file versions for previews', () => {
  it('returns sizes and image data from commits, the staging area and the working tree', async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo.dir, 'logo ñ.png'), PNG);
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', 'feat: logo']);
    const sha = repo.head();
    writeFileSync(path.join(repo.dir, 'logo ñ.png'), Buffer.concat([PNG, PNG]));
    const workspace = await workspaceFor(repo.dir);
    const committed = await workspace.diffBlob({ rev: sha, path: 'logo ñ.png' });
    expect(committed).toMatchObject({ exists: true, size: PNG.length, mime: 'image/png' });
    expect(Buffer.from(committed.data, 'base64').equals(PNG)).toBe(true);
    expect(await workspace.diffBlob({ rev: ':', path: 'logo ñ.png' })).toMatchObject({ exists: true, size: PNG.length });
    expect(await workspace.diffBlob({ rev: 'worktree', path: 'logo ñ.png' })).toMatchObject({ exists: true, size: PNG.length * 2 });
    expect(await workspace.diffBlob({ rev: `${sha}^1`, path: 'logo ñ.png' })).toMatchObject({ exists: false });
    expect(await workspace.diffBlob({ rev: 'HEAD', path: 'README.md' })).toMatchObject({ exists: true, mime: null, data: null });
  });

  it('refuses revisions and paths it does not expect', async () => {
    const workspace = await workspaceFor(createRepo().dir);
    await expect(workspace.diffBlob({ rev: 'HEAD~1', path: 'README.md' })).rejects.toThrow(/Choose a version/);
    await expect(workspace.diffBlob({ rev: '--output=x', path: 'README.md' })).rejects.toThrow(/Choose a version/);
    await expect(workspace.diffBlob({ rev: 'worktree', path: '../outside.png' })).rejects.toThrow(/relative to the repository root/);
    await expect(workspace.diffBlob({ rev: 'HEAD', path: '/etc/passwd' })).rejects.toThrow(/relative to the repository root/);
  });
});
