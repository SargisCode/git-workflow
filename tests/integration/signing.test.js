import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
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

function sshKeygen() {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
    return true;
  } catch (error) {
    return error.status !== undefined && error.code !== 'ENOENT';
  }
}

describe('commit signing', () => {
  it('saves signing settings in the repository config only, and turns them off again', async () => {
    const repo = createRepo();
    const keys = tempDir('gw-keys ñ-');
    const pub = path.join(keys, 'id_test.pub');
    writeFileSync(pub, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLE test\n');
    const workspace = await workspaceFor(repo);
    const result = await workspace.signingConfigure({ format: 'ssh', key: pub, signCommits: true, signTags: false });
    expect(result.status).toMatchObject({ format: 'ssh', key: { value: pub, scope: 'local' }, signCommits: { value: 'true', scope: 'local' }, signTags: { value: 'false', scope: 'local' } });
    expect(repo.git(['config', '--local', 'user.signingkey'])).toBe(pub);

    const off = await workspace.signingDisable();
    expect(off.status.signCommits).toEqual({ scope: 'local', value: 'false' });
    expect(repo.git(['config', '--local', 'user.signingkey'])).toBe(pub);
  });

  it('refuses unknown formats and unusable keys', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    await expect(workspace.signingConfigure({ format: 'pgp2', key: 'x' })).rejects.toThrow(/OpenPGP, SSH or X\.509/);
    await expect(workspace.signingConfigure({ format: 'openpgp', key: '' })).rejects.toThrow(/signing key/);
    await expect(workspace.signingConfigure({ format: 'openpgp', key: 'ABC\nDEF' })).rejects.toThrow(/signing key/);
    await expect(workspace.signingConfigure({ format: 'openpgp', key: '--global' })).rejects.toThrow(/signing key/);
    await expect(workspace.signingConfigure({ format: 'ssh', key: '/no/such/key.pub' })).rejects.toThrow(/public key/);
    expect(() => repo.git(['config', '--local', 'gpg.format'])).toThrow();
  });

  it('reports unsigned commits', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    const result = await workspace.verifySignature({ sha: repo.git(['rev-parse', 'HEAD']) });
    expect(result).toMatchObject({ code: 'N', state: 'none' });
    await expect(workspace.verifySignature({ sha: 'HEAD' })).rejects.toThrow(/Choose a commit/);
  });

  it.skipIf(!sshKeygen())('signs commits with an SSH key and verifies them', async () => {
    const repo = createRepo();
    const keys = tempDir('gw-keys-');
    const key = path.join(keys, 'id_ed25519');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test@example.com', '-f', key]);
    const allowed = path.join(keys, 'allowed_signers');
    writeFileSync(allowed, `test@example.com ${execFileSync('ssh-keygen', ['-y', '-f', key]).toString().trim()}\n`);
    repo.git(['config', 'gpg.ssh.allowedSignersFile', allowed]);
    repo.git(['config', 'user.email', 'test@example.com']);
    const workspace = await workspaceFor(repo);
    await workspace.signingConfigure({ format: 'ssh', key: `${key}.pub`, signCommits: true });
    repo.write('signed.txt', 'signed\n');
    repo.git(['add', 'signed.txt']);
    repo.git(['commit', '-q', '-m', 'signed commit']);
    const result = await workspace.verifySignature({ sha: repo.git(['rev-parse', 'HEAD']) });
    expect(result).toMatchObject({ code: 'G', state: 'good', signer: 'test@example.com' });
  });
});
