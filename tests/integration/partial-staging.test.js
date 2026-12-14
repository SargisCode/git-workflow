import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { buildPatch } from '../../src/git/partial.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo, DEFAULT_CONFIG } from '../helpers/repo.js';

afterEach(cleanupTemp);

const FILE = 'src ñ/[a] b.txt';
const twelve = (first, last) => [first, ...Array.from({ length: 10 }, (_, index) => `line ${index + 2}`), last].join('\n') + '\n';

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

function setup(content, config = DEFAULT_CONFIG) {
  const repo = createRepo({ config, commit: false });
  repo.git(['config', 'core.autocrlf', 'false']);
  writeFileSync(path.join(repo.dir, 'placeholder'), '');
  repo.write(FILE, content);
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '-m', 'chore: start']);
  return repo;
}

const indexed = (repo, file = FILE) => execFileSync('git', ['show', `:${file}`], { cwd: repo.dir }).toString('utf8');
const onDisk = (repo, file = FILE) => readFileSync(path.join(repo.dir, file), 'utf8');

describe('staging parts of a file', () => {
  it('stages one hunk and leaves the other unstaged', async () => {
    const repo = setup(twelve('first', 'last'));
    repo.write(FILE, twelve('FIRST', 'LAST'));
    const workspace = await workspaceFor(repo);
    const diff = await workspace.diff({ path: FILE, kind: 'worktree' });
    expect(diff.partial).toEqual({ allowed: true, reason: null });
    const result = await workspace.stageLines({ path: FILE, selection: [{ hunk: 1, lines: null }], fingerprint: diff.fingerprint });
    expect(result.ok).toBe(true);
    expect(result.count).toBe(2);
    expect(indexed(repo)).toBe(twelve('first', 'LAST'));
    expect(onDisk(repo)).toBe(twelve('FIRST', 'LAST'));
  });

  it('stages and unstages single lines', async () => {
    const repo = setup('a\nb\nc\n');
    repo.write(FILE, 'a\nB\nc\nd\n');
    const workspace = await workspaceFor(repo);
    const unstaged = await workspace.diff({ path: FILE, kind: 'worktree' });
    await workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: [4] }], fingerprint: unstaged.fingerprint });
    expect(indexed(repo)).toBe('a\nb\nc\nd\n');
    const again = await workspace.diff({ path: FILE, kind: 'worktree' });
    await workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: [1] }], fingerprint: again.fingerprint });
    expect(indexed(repo)).toBe('a\nc\nd\n');
    const staged = await workspace.diff({ path: FILE, kind: 'staged' });
    expect(staged.text).toContain('-b');
    await workspace.unstageLines({ path: FILE, selection: [{ hunk: 0, lines: [3] }], fingerprint: staged.fingerprint });
    expect(indexed(repo)).toBe('a\nc\n');
    expect(onDisk(repo)).toBe('a\nB\nc\nd\n');
  });

  it('discards only the chosen lines from the working tree', async () => {
    const repo = setup('a\nb\nc\n');
    repo.write(FILE, 'a\nB\nc\nd\n');
    const workspace = await workspaceFor(repo);
    const diff = await workspace.diff({ path: FILE, kind: 'worktree' });
    await workspace.discardLines({ path: FILE, selection: [{ hunk: 0, lines: [1, 2] }], fingerprint: diff.fingerprint });
    expect(onDisk(repo)).toBe('a\nb\nc\nd\n');
    expect(indexed(repo)).toBe('a\nb\nc\n');
  });

  it('keeps Windows line endings', async () => {
    const repo = setup('a\r\nb\r\nc\r\n');
    repo.write(FILE, 'a\r\nB\r\nc\r\nd\r\n');
    const workspace = await workspaceFor(repo);
    const diff = await workspace.diff({ path: FILE, kind: 'worktree' });
    await workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: [4] }], fingerprint: diff.fingerprint });
    expect(indexed(repo)).toBe('a\r\nb\r\nc\r\nd\r\n');
  });

  it('handles files without a final newline', async () => {
    const repo = setup('a\nb');
    repo.write(FILE, 'a\nb\nc');
    const workspace = await workspaceFor(repo);
    const diff = await workspace.diff({ path: FILE, kind: 'worktree' });
    for (const lines of [[3], [4]]) {
      await expect(workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines }], fingerprint: diff.fingerprint })).rejects.toThrow(/no line break/);
    }
    expect(indexed(repo)).toBe('a\nb');
    expect(onDisk(repo)).toBe('a\nb\nc');
    await workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: [1, 3] }], fingerprint: diff.fingerprint });
    expect(indexed(repo)).toBe('a\nb\n');
    const rest = await workspace.diff({ path: FILE, kind: 'worktree' });
    await workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: null }], fingerprint: rest.fingerprint });
    expect(indexed(repo)).toBe('a\nb\nc');
  });

  it('refuses when the file changed after the diff was shown', async () => {
    const repo = setup('a\nb\nc\n');
    repo.write(FILE, 'a\nB\nc\n');
    const workspace = await workspaceFor(repo);
    const diff = await workspace.diff({ path: FILE, kind: 'worktree' });
    repo.write(FILE, 'a\nB\nC\n');
    await expect(workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: null }], fingerprint: diff.fingerprint })).rejects.toThrow(/changed since the diff was shown/);
    await expect(workspace.discardLines({ path: FILE, selection: [{ hunk: 0, lines: null }], fingerprint: diff.fingerprint })).rejects.toThrow(/changed since the diff was shown/);
    expect(indexed(repo)).toBe('a\nb\nc\n');
    expect(onDisk(repo)).toBe('a\nB\nC\n');
  });

  it('refuses selections that are not changed lines', async () => {
    const repo = setup('a\nb\nc\n');
    repo.write(FILE, 'a\nB\nc\n');
    const workspace = await workspaceFor(repo);
    const { fingerprint } = await workspace.diff({ path: FILE, kind: 'worktree' });
    await expect(workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: [0] }], fingerprint })).rejects.toThrow(/no longer matches/);
    await expect(workspace.stageLines({ path: FILE, selection: [{ hunk: 3, lines: null }], fingerprint })).rejects.toThrow(/no longer matches/);
    await expect(workspace.stageLines({ path: FILE, selection: [], fingerprint })).rejects.toThrow(/Choose the changes/);
    await expect(workspace.unstageLines({ path: FILE, selection: [{ hunk: 0, lines: null }], fingerprint })).rejects.toThrow();
    expect(indexed(repo)).toBe('a\nb\nc\n');
  });

  it('explains why parts of some files cannot be picked', async () => {
    const repo = setup('a\nb\n');
    repo.write(FILE, 'a\nB\n');
    repo.write('new ñ.txt', 'x\n');
    writeFileSync(path.join(repo.dir, 'image.bin'), Buffer.from([0, 1, 2, 0]));
    repo.git(['add', 'image.bin']);
    repo.git(['commit', '-q', '-m', 'chore: binary']);
    writeFileSync(path.join(repo.dir, 'image.bin'), Buffer.from([0, 3, 2, 0]));
    const workspace = await workspaceFor(repo);
    expect((await workspace.diff({ path: 'new ñ.txt', kind: 'worktree' })).partial.allowed).toBe(false);
    expect((await workspace.diff({ path: 'image.bin', kind: 'worktree' })).partial.reason).toMatch(/binary/);
    const spaced = await workspace.diff({ path: FILE, kind: 'worktree', ignoreWhitespace: true });
    expect(spaced.partial.reason).toMatch(/Ignore whitespace/);
    expect(spaced.fingerprint).toBeNull();
    repo.git(['add', 'new ñ.txt']);
    expect((await workspace.diff({ path: 'new ñ.txt', kind: 'staged' })).partial.reason).toMatch(/new/);
  });

  it('is not offered with isolated staging', async () => {
    const repo = setup('a\nb\n', { ...DEFAULT_CONFIG, staging: { mode: 'isolated' } });
    repo.write(FILE, 'a\nB\n');
    const workspace = await workspaceFor(repo);
    const diff = await workspace.diff({ path: FILE, kind: 'worktree' });
    expect(diff.partial.reason).toMatch(/isolated staging/);
    await expect(workspace.stageLines({ path: FILE, selection: [{ hunk: 0, lines: null }], fingerprint: diff.fingerprint })).rejects.toThrow(/isolated staging/);
  });
});

describe('building patches', () => {
  const text = ['diff --git a/f b/f', 'index 1..2 100644', '--- a/f', '+++ b/f', '@@ -1,3 +1,4 @@ ctx', ' a', '-b', '+B', ' c', '+d', ''].join('\n');

  it('turns unchosen lines into context or drops them', () => {
    expect(buildPatch(text, [{ hunk: 0, lines: [4] }], { reverse: false }).patch).toBe(['diff --git a/f b/f', '--- a/f', '+++ b/f', '@@ -1,3 +1,4 @@', ' a', ' b', ' c', '+d', ''].join('\n'));
    expect(buildPatch(text, [{ hunk: 0, lines: [4] }], { reverse: true }).patch).toBe(['diff --git a/f b/f', '--- a/f', '+++ b/f', '@@ -1,3 +1,4 @@', ' a', ' B', ' c', '+d', ''].join('\n'));
  });
});
