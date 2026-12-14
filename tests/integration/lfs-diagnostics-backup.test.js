import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { parseCountObjects, parseFsck } from '../../src/git/diagnostics.js';
import { GitClient } from '../../src/git/git-client.js';
import { parseLfsFiles, parseTrackedPatterns } from '../../src/git/lfs.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const lfsInstalled = spawnSync('git', ['lfs', 'version'], { encoding: 'utf8' }).status === 0;
const refs = (dir) => execFileSync('git', ['-C', dir, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'], { encoding: 'utf8' });

async function workspaceFor(dir) {
  const opened = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

describe('Git LFS', () => {
  it('parses tracked patterns and LFS files', () => {
    expect(parseTrackedPatterns('Listing tracked patterns\n    *.psd (.gitattributes)\n    assets/** (assets/.gitattributes)\nListing excluded patterns\n    *.txt (.gitattributes as excluded)\n')).toEqual([
      { pattern: '*.psd', source: '.gitattributes', excluded: false },
      { pattern: 'assets/**', source: 'assets/.gitattributes', excluded: false },
    ]);
    const oid = 'a'.repeat(64);
    expect(parseLfsFiles(`${oid} * art/cover ñ.psd (12 KB)\n${oid.slice(0, 10)} - big.bin\n`)).toEqual([
      { oid, downloaded: true, path: 'art/cover ñ.psd', size: '12 KB' },
      { oid: oid.slice(0, 10), downloaded: false, path: 'big.bin', size: null },
    ]);
  });

  it.skipIf(lfsInstalled)('reports when Git LFS is not installed and refuses LFS changes', async () => {
    const workspace = await workspaceFor(createRepo().dir);
    expect(await workspace.lfsStatus()).toMatchObject({ installed: false, patterns: [], files: [] });
    await expect(workspace.lfsTrack({ pattern: '*.psd' })).rejects.toThrow(/not installed/);
  });

  it.skipIf(!lfsInstalled)('tracks and untracks patterns and lists LFS files apart from Git objects', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo.dir);
    await workspace.lfsInstall();
    await workspace.lfsTrack({ pattern: '*.psd' });
    await expect(workspace.lfsTrack({ pattern: '--force' })).rejects.toThrow(/file pattern/);
    repo.write('art/cover ñ.psd', 'binary-ish content\n');
    repo.git(['add', '.gitattributes', 'art']);
    repo.git(['commit', '-q', '-m', 'art']);
    const status = await workspace.lfsStatus();
    expect(status).toMatchObject({ installed: true, configured: true, filesTotal: 1, missing: 0 });
    expect(status.patterns.map((entry) => entry.pattern)).toEqual(['*.psd']);
    expect(status.files[0]).toMatchObject({ path: 'art/cover ñ.psd', downloaded: true });
    expect(status.storage.files).toBe(1);
    expect(execFileSync('git', ['-C', repo.dir, 'cat-file', '-p', 'HEAD:art/cover ñ.psd'], { encoding: 'utf8' })).toMatch(/^version https:\/\/git-lfs/);
    await workspace.lfsUntrack({ pattern: '*.psd' });
    expect((await workspace.lfsStatus()).patterns).toEqual([]);
  });
});

describe('diagnostics', () => {
  it('parses count-objects and fsck output', () => {
    expect(parseCountObjects('count: 3\nsize: 2\nin-pack: 10\npacks: 1\nsize-pack: 5\nprune-packable: 0\ngarbage: 1\nsize-garbage: 4\n')).toEqual({
      looseObjects: 3, looseBytes: 2048, packedObjects: 10, packs: 1, packBytes: 5120, prunePackable: 0, garbage: 1, garbageBytes: 4096,
    });
    const parsed = parseFsck(`unreachable blob ${'a'.repeat(40)}\ndangling commit ${'b'.repeat(40)}\n`, `Checking object directories\nerror: ${'c'.repeat(40)}: object corrupt or missing\n`);
    expect(parsed.counts).toEqual({ 'unreachable blob': 1, 'dangling commit': 1 });
    expect(parsed.problems).toEqual([`error: ${'c'.repeat(40)}: object corrupt or missing`]);
  });

  it('summarizes the repository, checks integrity and cleans up only when asked', async () => {
    const repo = createRepo({ files: { 'a b.txt': 'a\n' } });
    execFileSync('git', ['-C', repo.dir, 'hash-object', '-w', '--stdin'], { input: 'orphan blob\n' });
    const workspace = await workspaceFor(repo.dir);
    const summary = await workspace.diagnostics();
    expect(summary.objects.looseObjects).toBeGreaterThan(0);
    expect(summary.refs.branches).toBeGreaterThan(0);
    expect(summary.metadata.bytes).toBeGreaterThan(0);

    const fsck = await workspace.diagnosticsFsck();
    expect(fsck.ok).toBe(true);
    expect(fsck.counts['unreachable blob']).toBe(1);
    expect(execFileSync('git', ['-C', repo.dir, 'count-objects'], { encoding: 'utf8' })).not.toMatch(/^0 objects/);

    const result = await workspace.diagnosticsGc();
    expect(result.before).toBeGreaterThan(0);
    expect(parseCountObjects(execFileSync('git', ['-C', repo.dir, 'count-objects', '-v'], { encoding: 'utf8' })).packedObjects).toBeGreaterThan(0);
  });

  it('finds remote-tracking branches deleted on the remote and prunes them on request', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', 'origin', 'HEAD:main', 'HEAD:refs/heads/old-feature']);
    repo.git(['fetch', '-q', 'origin']);
    repo.git(['branch', '-q', '--track', 'local-old', 'origin/old-feature']);
    execFileSync('git', ['-C', remote, 'branch', '-D', 'old-feature']);
    const workspace = await workspaceFor(repo.dir);
    expect((await workspace.diagnosticsStaleRefs()).stale).toEqual([{ remote: 'origin', ref: 'origin/old-feature' }]);
    await expect(workspace.diagnosticsPrune({ remote: '--all' })).rejects.toThrow(/Choose one of the remotes/);
    await workspace.diagnosticsPrune({ remote: 'origin' });
    expect((await workspace.diagnosticsStaleRefs()).stale).toEqual([]);
    expect((await workspace.diagnostics()).goneUpstreams).toEqual([{ branch: 'local-old', upstream: 'origin/old-feature' }]);
    expect(repo.git(['branch', '--list', 'local-old'])).toMatch(/local-old/);
  });
});

describe('backup and restore', () => {
  it('makes verified full and bare backups and restores them without overwriting', async () => {
    const repo = createRepo({ files: { 'ñ dir/file one.txt': '1\n' } });
    repo.git(['tag', 'v1']);
    repo.write('uncommitted.txt', 'work in progress\n');
    const workspace = await workspaceFor(repo.dir);
    const target = path.join(tempDir('gw-backup-'), 'Backups ñ');
    mkdirSync(target);

    const full = (await workspace.backupCreate({ kind: 'full', parent: target })).backup;
    expect(full.verification).toMatchObject({ ok: true, missingRefs: [] });
    expect(existsSync(path.join(full.path, 'uncommitted.txt'))).toBe(true);
    expect(refs(full.path)).toBe(refs(repo.dir));

    const bare = (await workspace.backupCreate({ kind: 'bare', parent: target })).backup;
    expect(bare.verification.ok).toBe(true);
    expect(bare.path.endsWith('.git')).toBe(true);
    expect(refs(bare.path)).toBe(refs(repo.dir));
    expect(await workspace.backupInspect({ path: bare.path })).toMatchObject({ kind: 'bare', verification: { ok: true } });

    await expect(workspace.backupCreate({ kind: 'full', parent: path.join(repo.dir, 'ñ dir') })).rejects.toThrow(/outside the repository/);
    await expect(workspace.backupCreate({ kind: 'zip', parent: target })).rejects.toThrow(/full backup or a bare/);

    const restoreTo = tempDir('gw-restore-');
    const restored = (await workspace.backupRestore({ source: bare.path, parent: restoreTo, name: 'restored repo' })).restored;
    expect(restored.kind).toBe('bare');
    expect(execFileSync('git', ['-C', restored.path, 'log', '--format=%s', '-1'], { encoding: 'utf8' }).trim()).toBe(repo.git(['log', '--format=%s', '-1']).trim());
    await expect(workspace.backupRestore({ source: full.path, parent: restoreTo, name: 'restored repo' })).rejects.toThrow(/not empty/);
    expect(readdirSync(restored.path).includes('uncommitted.txt')).toBe(false);

    const fromFull = (await workspace.backupRestore({ source: full.path, parent: restoreTo, name: 'from full' })).restored;
    expect(existsSync(path.join(fromFull.path, 'uncommitted.txt'))).toBe(true);
    await expect(workspace.backupRestore({ source: full.path, parent: full.path, name: 'inside' })).rejects.toThrow(/outside the backup/);
  });

  it('refuses to restore a damaged backup', async () => {
    const repo = createRepo({ files: { 'a.txt': 'a\n' } });
    const workspace = await workspaceFor(repo.dir);
    const target = tempDir('gw-backup-');
    const full = (await workspace.backupCreate({ kind: 'full', parent: target })).backup;
    const blob = execFileSync('git', ['-C', full.path, 'rev-parse', 'HEAD:a.txt'], { encoding: 'utf8' }).trim();
    rmSync(path.join(full.path, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    const inspected = await workspace.backupInspect({ path: full.path });
    expect(inspected.verification.ok).toBe(false);
    const restoreTo = tempDir('gw-restore-');
    await expect(workspace.backupRestore({ source: full.path, parent: restoreTo, name: 'copy' })).rejects.toThrow(/integrity check/);
    expect(existsSync(path.join(restoreTo, 'copy'))).toBe(false);
    writeFileSync(path.join(restoreTo, 'note.txt'), 'x');
    await expect(workspace.backupInspect({ path: restoreTo })).rejects.toThrow(/not a Git repository/);
  });
});
