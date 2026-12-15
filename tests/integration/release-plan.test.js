import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRemote, createRepo, git } from '../helpers/repo.js';

afterEach(cleanupTemp);

async function workspaceFor(dir) {
  const repo = await Repository.open(new GitClient({ cwd: dir, env: process.env }));
  return new AppWorkspace({ repo, services: new WorkflowServices(process.env), env: process.env });
}

function commitFile(repo, file, text, message) {
  writeFileSync(path.join(repo.dir, file), text);
  repo.git(['add', '--', file]);
  repo.git(['commit', '-q', '-m', message]);
}

describe('prepare release', () => {
  it('plans the next version from the commits since the last tag', async () => {
    const repo = createRepo();
    commitFile(repo, 'package.json', '{\n  "name": "shop",\n  "version": "1.4.0"\n}\n', 'chore: package');
    repo.git(['tag', '-a', 'v1.4.0', '-m', 'v1.4.0']);
    repo.git(['tag', 'v9.0.0-rc.1']);
    commitFile(repo, 'frontend/app.js', 'export const app = 2;\n', 'feat(frontend): new home page');
    commitFile(repo, 'backend/server.js', 'export const server = 2;\n', 'fix(backend): crash on start');
    const workspace = await workspaceFor(repo.dir);

    const plan = await workspace.releasePlan();
    expect(plan).toMatchObject({ current: 'v1.4.0', next: 'v1.5.0', level: 'minor', branch: 'main', packageJson: { path: 'package.json', version: '1.4.0' }, changelog: { exists: false }, github: false });
    expect(plan.reasons.map((entry) => entry.subject)).toEqual(['feat(frontend): new home page']);
    expect(plan.notes).toContain('### Features\n\n- **frontend:** new home page');
    expect(plan.notes).toContain('### Fixes\n\n- **backend:** crash on start');

    const frontend = await workspace.releasePlan({ component: 'frontend' });
    expect(frontend).toMatchObject({ current: null, next: 'frontend@v0.1.0', first: true });
    expect(frontend.commits.map((entry) => entry.subject)).toEqual(['feat(frontend): new home page', 'chore: initial commit']);
    await expect(workspace.releasePlan({ component: 'nope' })).rejects.toThrow('There is no component "nope".');
  });

  it('writes the changelog and version, commits, tags and pushes only when asked', async () => {
    const remote = createRemote();
    const repo = createRepo();
    commitFile(repo, 'package.json', '{\n  "name": "shop",\n  "version": "1.4.0",\n  "private": true\n}\n', 'chore: package');
    repo.git(['tag', '-a', 'v1.4.0', '-m', 'v1.4.0']);
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    commitFile(repo, 'backend/server.js', 'export const server = 2;\n', 'fix(backend): crash on start');
    writeFileSync(path.join(repo.dir, 'frontend', 'app.js'), 'unrelated work\n');
    repo.git(['add', '--', 'frontend/app.js']);
    const workspace = await workspaceFor(repo.dir);
    const plan = await workspace.releasePlan();
    expect(plan.next).toBe('v1.4.1');

    await expect(workspace.releaseApply({ version: 'v1.4.0', notes: plan.notes })).rejects.toThrow('v1.4.0 is not newer than v1.4.0.');
    await expect(workspace.releaseApply({ version: 'next', notes: plan.notes })).rejects.toThrow('Use a version like');
    await expect(workspace.releaseApply({ version: 'v1.4.1', notes: ' ' })).rejects.toThrow('Write the release notes first.');

    const result = await workspace.releaseApply({ version: 'v1.4.1', notes: plan.notes, changelog: true, packageJson: true, tag: true, push: true });
    expect(result.lines.map((line) => line.text)).toEqual(['Committed CHANGELOG.md and package.json as “chore(release): v1.4.1”.', 'Tagged v1.4.1.', 'Pushed main.', 'Pushed the tag v1.4.1 to origin.']);
    expect(readFileSync(path.join(repo.dir, 'CHANGELOG.md'), 'utf8')).toBe(`# Changelog\n\n${plan.notes}`);
    expect(JSON.parse(readFileSync(path.join(repo.dir, 'package.json'), 'utf8'))).toEqual({ name: 'shop', version: '1.4.1', private: true });
    expect(repo.git(['log', '-1', '--format=%s']).trim()).toBe('chore(release): v1.4.1');
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD']).trim().split('\n').sort()).toEqual(['CHANGELOG.md', 'package.json']);
    expect(repo.git(['diff', '--cached', '--name-only']).trim()).toBe('frontend/app.js');
    expect(repo.git(['tag', '-l', '--format=%(contents:subject)', 'v1.4.1']).trim()).toBe(plan.notes.split('\n')[0]);
    expect(git(remote, ['rev-parse', 'v1.4.1^{commit}']).trim()).toBe(repo.git(['rev-parse', 'HEAD']).trim());
    expect(git(remote, ['rev-parse', 'main']).trim()).toBe(repo.git(['rev-parse', 'HEAD']).trim());

    await expect(workspace.releaseApply({ version: 'v1.4.1', notes: plan.notes })).rejects.toThrow('is not newer than');
    const tagOnly = await workspace.releaseApply({ version: 'v1.4.2', notes: '## v1.4.2\n\n- Maintenance only.\n' });
    expect(tagOnly.lines.map((line) => line.text)).toEqual(['Tagged v1.4.2.']);
    expect(git(remote, ['tag'])).not.toContain('v1.4.2');
  });
});
