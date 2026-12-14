import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCloneSource, RepositoryCloner, repositoryName } from '../../src/app/clone.js';
import { parseProgress } from '../../src/engine/progress.js';
import { cleanupTemp, createRemote, createRepo, git, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

function remoteWithHistory() {
  const repo = createRepo();
  const remote = createRemote();
  repo.git(['remote', 'add', 'origin', remote]);
  repo.git(['push', '-q', 'origin', 'main']);
  return remote;
}

describe('clone sources', () => {
  it('accepts the usual address forms', () => {
    expect(parseCloneSource('https://github.com/owner/repo.git')).toMatchObject({ kind: 'https', host: 'github.com' });
    expect(parseCloneSource('git@github.com:owner/repo.git')).toMatchObject({ kind: 'ssh', host: 'github.com' });
    expect(parseCloneSource('ssh://git@example.com:2222/team/repo.git')).toMatchObject({ kind: 'ssh', host: 'example.com' });
    expect(parseCloneSource('owner/repo')).toMatchObject({ url: 'https://github.com/owner/repo.git', host: 'github.com' });
  });

  it('refuses dangerous or unusable addresses', () => {
    expect(() => parseCloneSource('')).toThrow(/Enter the address/);
    expect(() => parseCloneSource('--upload-pack=touch /tmp/x')).toThrow();
    expect(() => parseCloneSource('ext::sh -c touch% /tmp/pwned')).toThrow();
    expect(() => parseCloneSource('ext::ssh')).toThrow(/Remote helpers/);
    expect(() => parseCloneSource('https://user:ghp_secret@github.com/o/r.git')).toThrow(/password or token/);
    expect(() => parseCloneSource('ftp://example.com/repo.git')).toThrow(/not supported/);
    expect(() => parseCloneSource('just words')).toThrow(/no spaces/);
  });

  it('derives the folder name and reads progress lines', () => {
    expect(repositoryName('https://github.com/owner/My-Repo.git')).toBe('My-Repo');
    expect(repositoryName('git@host:team/tool.git/')).toBe('tool');
    expect(parseProgress('Receiving objects:  45% (450/1000), 1.2 MiB | 2 MiB/s')).toMatchObject({ phase: 'Receiving objects', percent: 45 });
    expect(parseProgress('remote: Counting objects: 100% (12/12), done.')).toMatchObject({ phase: 'Counting objects', percent: 100 });
    expect(parseProgress('Cloning into repo...')).toBeNull();
  });
});

describe('repository cloner', () => {
  it('clones into a new folder under the chosen location', async () => {
    const remote = remoteWithHistory();
    const parent = tempDir('gw-clone-');
    const cloner = new RepositoryCloner({ env: process.env });
    const result = await cloner.clone({ url: remote, parent, name: 'copy' });
    expect(result.path).toBe(path.join(parent, 'copy'));
    expect(git(result.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main');
    expect(existsSync(path.join(result.path, 'frontend/app.js'))).toBe(true);
    expect(cloner.status).toEqual({ running: false });
  });

  it('refuses a folder that already holds files', async () => {
    const remote = remoteWithHistory();
    const parent = tempDir('gw-clone-');
    mkdirSync(path.join(parent, 'taken'));
    writeFileSync(path.join(parent, 'taken', 'keep.txt'), 'mine\n');
    const cloner = new RepositoryCloner({ env: process.env });
    expect(() => cloner.plan({ url: remote, parent, name: 'taken' })).toThrow(/already exists and is not empty/);
    expect(() => cloner.plan({ url: remote, parent, name: '../escape' })).toThrow(/plain folder name/);
    expect(() => cloner.plan({ url: remote, parent: 'relative/dir', name: 'x' })).toThrow(/Choose the folder/);
  });

  it('removes what a failed clone left behind and explains the failure', async () => {
    const parent = tempDir('gw-clone-');
    const missing = path.join(tempDir('gw-none-'), 'nothing-here.git');
    mkdirSync(missing);
    const cloner = new RepositoryCloner({ env: process.env });
    await expect(cloner.clone({ url: missing, parent, name: 'broken' })).rejects.toThrow(/Cloning failed|not found|does not appear/i);
    expect(readdirSync(parent)).toEqual([]);
  });

  it('can be cancelled, leaving nothing behind', async () => {
    const remote = remoteWithHistory();
    const parent = tempDir('gw-clone-');
    const cloner = new RepositoryCloner({ env: process.env });
    const running = cloner.clone({ url: remote, parent, name: 'stopped' });
    expect(cloner.status).toMatchObject({ running: true, target: path.join(parent, 'stopped') });
    expect(() => cloner.clone({ url: remote, parent, name: 'second' })).toThrow(/already running/);
    cloner.cancel();
    await expect(running).rejects.toThrow(/cancelled/);
    expect(existsSync(path.join(parent, 'stopped'))).toBe(false);
  });
});
