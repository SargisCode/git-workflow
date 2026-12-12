import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { parseMerged } from '../../src/git/conflicts.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const BASE = ['line 1', 'line 2', 'title = "Shop"', 'line 4', 'line 5', 'line 6', 'line 7', 'color = blue', 'line 9', ''].join('\n');

function attempt(dir, args) {
  return spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
}

async function open(dir) {
  return Repository.open(new GitClient({ cwd: dir, env: process.env }));
}

function commitFile(repo, file, content, message) {
  repo.write(file, content);
  repo.git(['add', file]);
  repo.git(['commit', '-q', '-m', message]);
}

function conflicted({ rebase = false } = {}) {
  const repo = createRepo();
  commitFile(repo, 'frontend/config.txt', BASE, 'chore: base config');
  repo.git(['switch', '-q', '-c', 'other']);
  commitFile(repo, 'frontend/config.txt', BASE.replace('title = "Shop"', 'title = "Store"').replace('color = blue', 'color = green'), 'feat: theirs');
  repo.git(['switch', '-q', 'main']);
  commitFile(repo, 'frontend/config.txt', BASE.replace('title = "Shop"', 'title = "Market"').replace('line 5', 'line five').replace('color = blue', 'color = red'), 'feat: ours');
  const result = rebase ? attempt(repo.dir, ['rebase', 'other']) : attempt(repo.dir, ['merge', '--no-edit', 'other']);
  expect(result.status).not.toBe(0);
  return repo;
}

describe('conflict parsing', () => {
  it('splits merge-file output into common runs and conflicts, keeping line endings', () => {
    const m = (char, label) => `${char.repeat(31)}${label ? ` ${label}` : ''}\n`;
    const text = `a\n${m('<', 'current')}ours\n${m('|', 'base')}base\n${m('=')}theirs\n${m('>', 'incoming')}b`;
    expect(parseMerged(text)).toEqual([
      { type: 'common', lines: ['a\n'] },
      { type: 'conflict', current: ['ours\n'], base: ['base\n'], incoming: ['theirs\n'] },
      { type: 'common', lines: ['b'] },
    ]);
  });
});

describe('conflict resolver', () => {
  it('describes a merge conflict with both sides, the base and only the conflicting lines', async () => {
    const repo = conflicted();
    const resolver = (await open(repo.dir)).conflicts;
    const summary = await resolver.summary();
    expect(summary).toMatchObject({ operation: 'merge', files: [{ path: 'frontend/config.txt', kind: 'both-modified' }], canContinue: false, canAbort: true });
    expect(summary.sides).toMatchObject({ currentStage: 2, incomingStage: 3, currentDetail: 'main (HEAD)' });
    expect(summary.sides.incomingDetail).toMatch(/other/);
    const file = await resolver.file('frontend/config.txt');
    expect(file.textual).toBe(true);
    expect(file.conflicts).toBe(2);
    const conflicts = file.chunks.filter((chunk) => chunk.type === 'conflict');
    expect(conflicts[0]).toEqual({ type: 'conflict', current: ['title = "Market"\n'], base: ['title = "Shop"\n'], incoming: ['title = "Store"\n'] });
    expect(conflicts[1]).toMatchObject({ current: ['color = red\n'], incoming: ['color = green\n'] });
    expect(file.chunks.flatMap((chunk) => chunk.lines ?? [])).toContain('line five\n');
  });

  it('writes the resolution, stages it and finishes the merge', async () => {
    const repo = conflicted();
    const workspace = new AppWorkspace({ repo: await open(repo.dir), services: new WorkflowServices(process.env), env: process.env });
    const file = await workspace.conflictFile({ path: 'frontend/config.txt' });
    const content = file.chunks.map((chunk) => (chunk.type === 'common' ? chunk.lines.join('') : [...chunk.current, ...chunk.incoming].join(''))).join('');
    const resolved = await workspace.resolveConflict({ path: 'frontend/config.txt', content });
    expect(resolved).toMatchObject({ ok: true, left: 0 });
    expect(readFileSync(path.join(repo.dir, 'frontend/config.txt'), 'utf8')).toContain('title = "Market"\ntitle = "Store"\n');
    expect((await workspace.conflicts()).canContinue).toBe(true);
    const finished = await workspace.continueOperation();
    expect(finished.summary).toMatchObject({ finished: true, operation: null });
    expect(repo.git(['log', '-1', '--format=%p']).split(' ')).toHaveLength(2);
  });

  it('labels a rebase from your point of view and can take one whole side', async () => {
    const repo = conflicted({ rebase: true });
    const resolver = (await open(repo.dir)).conflicts;
    const summary = await resolver.summary();
    expect(summary.operation).toBe('rebase');
    expect(summary.sides).toMatchObject({ currentStage: 3, incomingStage: 2 });
    expect(summary.sides.currentDetail).toMatch(/feat: ours/);
    const file = await resolver.file('frontend/config.txt');
    expect(file.chunks.find((chunk) => chunk.type === 'conflict')).toMatchObject({ current: ['title = "Market"\n'], incoming: ['title = "Store"\n'] });
    await resolver.resolve({ path: 'frontend/config.txt', take: 'current' });
    expect(readFileSync(path.join(repo.dir, 'frontend/config.txt'), 'utf8')).toContain('color = red');
    const done = await resolver.continue();
    expect(done).toMatchObject({ finished: true });
    expect(repo.git(['log', '--format=%s', '-2']).split('\n')).toEqual(['feat: ours', 'feat: theirs']);
  });

  it('aborts and restores the state from before', async () => {
    const repo = conflicted();
    const before = repo.git(['rev-parse', 'ORIG_HEAD']);
    const resolver = (await open(repo.dir)).conflicts;
    const after = await resolver.abort();
    expect(after).toMatchObject({ operation: null, files: [] });
    expect(repo.git(['rev-parse', 'HEAD'])).toBe(before);
  });

  it('handles a file deleted on one side and binary files without line chunks', async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo.dir, 'frontend/logo.bin'), Buffer.from([0, 1, 2, 3]));
    commitFile(repo, 'frontend/gone.txt', 'keep me\n', 'chore: files');
    repo.git(['add', 'frontend/logo.bin']);
    repo.git(['commit', '-q', '-m', 'chore: logo']);
    repo.git(['switch', '-q', '-c', 'other']);
    repo.git(['rm', '-q', 'frontend/gone.txt']);
    writeFileSync(path.join(repo.dir, 'frontend/logo.bin'), Buffer.from([0, 9, 9, 9]));
    repo.git(['commit', '-q', '-am', 'feat: theirs']);
    repo.git(['switch', '-q', 'main']);
    commitFile(repo, 'frontend/gone.txt', 'changed here\n', 'feat: ours text');
    writeFileSync(path.join(repo.dir, 'frontend/logo.bin'), Buffer.from([0, 7, 7, 7]));
    repo.git(['commit', '-q', '-am', 'feat: ours logo']);
    expect(attempt(repo.dir, ['merge', '--no-edit', 'other']).status).not.toBe(0);
    const resolver = (await open(repo.dir)).conflicts;
    const gone = await resolver.file('frontend/gone.txt');
    expect(gone).toMatchObject({ kind: 'deleted-by-them', textual: false, current: { exists: true }, incoming: { exists: false } });
    const logo = await resolver.file('frontend/logo.bin');
    expect(logo).toMatchObject({ textual: false, current: { binary: true }, incoming: { binary: true } });
    await resolver.resolve({ path: 'frontend/gone.txt', take: 'incoming' });
    await resolver.resolve({ path: 'frontend/logo.bin', take: 'incoming' });
    expect(readFileSync(path.join(repo.dir, 'frontend/logo.bin'))).toEqual(Buffer.from([0, 9, 9, 9]));
    expect((await resolver.summary()).files).toEqual([]);
    expect(git(repo.dir, ['ls-files', 'frontend/gone.txt'])).toBe('');
  });

  it('turns a conflicting pull into a conflict summary instead of an error', async () => {
    const remote = createRemote();
    const repo = createRepo();
    commitFile(repo, 'frontend/config.txt', BASE, 'chore: base config');
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir('gw-other-');
    git(other, ['clone', '-q', remote, '.']);
    git(other, ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.invalid', 'commit', '-q', '-am', 'feat: theirs', '--allow-empty']);
    writeFileSync(path.join(other, 'frontend/config.txt'), BASE.replace('color = blue', 'color = green'));
    git(other, ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.invalid', 'commit', '-q', '-am', 'feat: green']);
    git(other, ['push', '-q', 'origin', 'main']);
    commitFile(repo, 'frontend/config.txt', BASE.replace('color = blue', 'color = red'), 'feat: red');
    repo.git(['fetch', '-q']);
    const workspace = new AppWorkspace({ repo: await open(repo.dir), services: new WorkflowServices(process.env), env: process.env });
    const result = await workspace.pull({ mode: 'merge' });
    expect(result).toMatchObject({ ok: false, conflicts: { operation: 'merge', files: [{ path: 'frontend/config.txt' }] } });
  });
});
