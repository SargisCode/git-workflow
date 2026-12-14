import { afterEach, describe, expect, it } from 'vitest';
import { hostingTarget } from '../../src/app/hosting.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const open = (dir) => Repository.open(new GitClient({ cwd: dir, env: process.env }));

describe('hostingTarget', () => {
  it('prefers the remote the branch tracks, then origin, and skips remotes that are not hosted', async () => {
    const repo = createRepo();
    expect(await hostingTarget(await open(repo.dir))).toBeNull();
    repo.git(['remote', 'add', 'mirror', '/srv/git/shop.git']);
    expect(await hostingTarget(await open(repo.dir))).toMatchObject({ remote: 'mirror', provider: null, supported: false });
    repo.git(['remote', 'add', 'origin', 'git@gitlab.com:acme/shop.git']);
    repo.git(['remote', 'add', 'fork', 'https://github.com/zoe/shop.git']);
    expect(await hostingTarget(await open(repo.dir))).toMatchObject({ remote: 'origin', provider: 'gitlab', supported: false });
    const branch = repo.git(['branch', '--show-current']).trim();
    repo.git(['config', `branch.${branch}.remote`, 'fork']);
    expect(await hostingTarget(await open(repo.dir))).toMatchObject({ remote: 'fork', provider: 'github', owner: 'zoe', repo: 'shop', supported: true, branch });
  });
});
