import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupTemp,
  createRemote,
  createRepo,
  git,
  run,
  scriptedUi,
  tempDir,
} from '../helpers/repo.js';

afterEach(cleanupTemp);

/** Repository with an "origin" remote and main tracking origin/main. */
function repoWithUpstream() {
  const repo = createRepo();
  const remote = createRemote();
  repo.git(['remote', 'add', 'origin', remote]);
  repo.git(['push', '-q', '-u', 'origin', 'main']);
  return { repo, remote };
}

function commitChange(repo, file = 'backend/server.js', message = 'fix(backend): change') {
  repo.write(file, `${Math.random()}\n`);
  repo.git(['add', file]);
  repo.git(['commit', '-q', '-m', message]);
}

/** A fake transport (git "ext::" remote) that fails like a real server would. */
function failingRemote(stderrText) {
  const dir = tempDir('gw-fake-remote-');
  const script = path.join(dir, 'remote.sh');
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(stderrText)} >&2\nexit 128\n`);
  chmodSync(script, 0o755);
  return `ext::${script}`;
}

describe('git push — with an upstream', () => {
  it('shows the destination, asks, then runs "git push"', async () => {
    const { repo, remote } = repoWithUpstream();
    commitChange(repo);
    const ui = scriptedUi({ confirmPush: true });

    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(ui.called('showPushSummary')[0].options).toMatchObject({
      branch: 'main',
      remote: 'origin',
      upstream: 'origin/main',
      destination: 'origin/main',
      ahead: 1,
      behind: 0,
    });
    expect(git(remote, ['rev-parse', 'main'])).toBe(repo.head());
    expect(result.output).toContain('Pushed "main" to origin/main.');
  });

  it('pushes nothing when the user declines', async () => {
    const { repo, remote } = repoWithUpstream();
    const remoteHead = git(remote, ['rev-parse', 'main']);
    commitChange(repo);

    const result = await run(['push'], { cwd: repo.dir, ui: scriptedUi({ confirmPush: false }) });

    expect(result.code).toBe(3);
    expect(result.output).toContain('Push cancelled. Nothing was pushed.');
    expect(git(remote, ['rev-parse', 'main'])).toBe(remoteHead);
  });

  it('skips the question when push.confirm is false', async () => {
    const repo = createRepo({
      config: { areas: { backend: { paths: ['backend/'] } }, push: { confirm: false } },
    });
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    commitChange(repo);

    const result = await run(['push'], { cwd: repo.dir, ui: scriptedUi() });

    expect(result.code).toBe(0);
    expect(git(remote, ['rev-parse', 'main'])).toBe(repo.head());
  });

  it('reports "nothing to push" when up to date', async () => {
    const { repo } = repoWithUpstream();
    const ui = scriptedUi();

    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(result.output).toContain('Nothing to push');
    expect(ui.called('confirmPush')).toEqual([]);
  });

  /** Someone else pushes a commit to main. */
  function remoteMovesOn(remote) {
    const other = tempDir('gw-other-');
    git(other, ['clone', '-q', remote, '.']);
    writeFileSync(path.join(other, 'docs/guide.md'), `someone else ${Math.random()}\n`);
    git(other, ['commit', '-qam', 'docs: other change']);
    git(other, ['push', '-q']);
  }

  it('reports "ahead" and pushes', async () => {
    const { repo, remote } = repoWithUpstream();
    commitChange(repo);
    commitChange(repo, 'frontend/app.js', 'feat(frontend): second');
    const ui = scriptedUi({ confirmPush: true });

    await run(['push', '--all'], { cwd: repo.dir, ui });

    expect(ui.called('showPushSummary')[0].options).toMatchObject({ ahead: 2, behind: 0 });
    expect(git(remote, ['rev-parse', 'main'])).toBe(repo.head());
  });

  it('reports "behind" without pushing or pulling', async () => {
    const { repo, remote } = repoWithUpstream();
    remoteMovesOn(remote);
    repo.git(['fetch', '-q']);
    const head = repo.head();
    const ui = scriptedUi();

    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(result.output).toContain('1 commit(s) behind origin/main');
    expect(result.output).toContain('git pull');
    expect(ui.called('confirmPush')).toEqual([]);
    expect(repo.head()).toBe(head);
  });

  it('stops on a diverged branch, explains the options and never force-pushes', async () => {
    const { repo, remote } = repoWithUpstream();
    remoteMovesOn(remote);
    const remoteHead = git(remote, ['rev-parse', 'main']);
    repo.git(['fetch', '-q']);
    commitChange(repo);
    const head = repo.head();
    const ui = scriptedUi();

    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code).toBe(1);
    expect(result.output).toContain('have diverged: 1 local and 1 remote commit(s)');
    expect(result.output).toContain('git pull --rebase');
    expect(result.output).toContain('never force-pushes');
    expect(ui.called('showPushSummary')[0].options).toMatchObject({ ahead: 1, behind: 1 });
    expect(ui.called('confirmPush')).toEqual([]);
    expect(git(remote, ['rev-parse', 'main'])).toBe(remoteHead);
    expect(repo.head()).toBe(head);
  });

  it('explains a rejection when the local view was stale (diverged on the server only)', async () => {
    const { repo, remote } = repoWithUpstream();
    remoteMovesOn(remote); // not fetched: locally it looks "ahead"
    const remoteHead = git(remote, ['rev-parse', 'main']);
    commitChange(repo);

    const result = await run(['push'], { cwd: repo.dir, ui: scriptedUi({ confirmPush: true }) });

    expect(result.code).not.toBe(0);
    expect(result.output).toContain('Push rejected');
    expect(result.output).toContain('never force-pushes');
    expect(git(remote, ['rev-parse', 'main'])).toBe(remoteHead);
  });
});

describe('git push — without an upstream', () => {
  it('offers to set the upstream and pushes the new branch', async () => {
    const { repo, remote } = repoWithUpstream();
    repo.git(['switch', '-q', '-c', 'feature/authentication']);
    commitChange(repo);
    const ui = scriptedUi({
      confirmSetUpstream: (options) => {
        expect(options).toEqual({ remote: 'origin', branch: 'feature/authentication' });
        return true;
      },
    });

    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(git(remote, ['rev-parse', 'feature/authentication'])).toBe(repo.head());
    expect(repo.git(['rev-parse', '--abbrev-ref', '@{upstream}'])).toBe(
      'origin/feature/authentication',
    );
    expect(ui.called('showPushSummary')[0].options).toMatchObject({
      upstream: null,
      destination: 'origin/feature/authentication',
      ahead: 1,
    });
  });

  it('changes nothing when the user declines to set the upstream', async () => {
    const { repo, remote } = repoWithUpstream();
    repo.git(['switch', '-q', '-c', 'feature/x']);
    commitChange(repo);

    const result = await run(['push'], {
      cwd: repo.dir,
      ui: scriptedUi({ confirmSetUpstream: false }),
    });

    expect(result.code).toBe(3);
    expect(() => git(remote, ['rev-parse', '--verify', 'feature/x'])).toThrow();
    expect(() => repo.git(['rev-parse', '--abbrev-ref', '@{upstream}'])).toThrow();
  });

  it('asks which remote to use when several exist and none is the default', async () => {
    const repo = createRepo();
    const a = createRemote();
    const b = createRemote();
    repo.git(['remote', 'add', 'upstream', a]);
    repo.git(['remote', 'add', 'fork', b]);
    const ui = scriptedUi({ selectRemote: 'fork', confirmSetUpstream: true });

    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(ui.called('selectRemote')[0].options.remotes).toEqual(['fork', 'upstream']);
    expect(git(b, ['rev-parse', 'main'])).toBe(repo.head());
  });

  it('requires --set-upstream in non-interactive mode', async () => {
    const repo = createRepo();
    repo.git(['remote', 'add', 'origin', createRemote()]);

    const refused = await run(['push', '--yes'], { cwd: repo.dir });
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('has no upstream');

    const accepted = await run(['push', '--yes', '--set-upstream'], { cwd: repo.dir });
    expect(accepted.code).toBe(0);
  });
});

describe('git push — errors', () => {
  it('explains a missing remote', async () => {
    const repo = createRepo();

    const result = await run(['push'], { cwd: repo.dir, ui: scriptedUi() });

    expect(result.code).toBe(1);
    expect(result.output).toContain('No Git remote is configured');
    expect(result.output).toContain('git remote add origin <url>');
  });

  it('refuses to push a detached HEAD', async () => {
    const { repo } = repoWithUpstream();
    repo.git(['switch', '-q', '--detach']);

    const result = await run(['push'], { cwd: repo.dir, ui: scriptedUi() });

    expect(result.code).toBe(1);
    expect(result.output).toContain('HEAD is detached');
  });

  it('classifies an authentication failure', async () => {
    const repo = createRepo();
    repo.git(['config', 'protocol.ext.allow', 'always']);
    repo.git([
      'remote',
      'add',
      'origin',
      failingRemote("fatal: Authentication failed for 'https://example.invalid/repo.git/'"),
    ]);

    const result = await run(['push'], {
      cwd: repo.dir,
      ui: scriptedUi({ confirmSetUpstream: true }),
    });

    expect(result.code).toBe(128);
    expect(result.output).toContain('authentication or authorization was rejected');
    expect(result.output).toContain('credential helper');
  });

  it('classifies a network failure', async () => {
    const repo = createRepo();
    repo.git(['config', 'protocol.ext.allow', 'always']);
    repo.git([
      'remote',
      'add',
      'origin',
      failingRemote(
        'ssh: Could not resolve hostname example.invalid: nodename nor servname provided',
      ),
    ]);

    const result = await run(['push'], {
      cwd: repo.dir,
      ui: scriptedUi({ confirmSetUpstream: true }),
    });

    expect(result.code).toBe(128);
    expect(result.output).toContain('the remote could not be reached');
  });

  it('classifies a real "connection refused"', async () => {
    const repo = createRepo();
    repo.git(['remote', 'add', 'origin', 'http://127.0.0.1:9/repo.git']);
    const result = await run(['push'], {
      cwd: repo.dir,
      ui: scriptedUi({ confirmSetUpstream: true }),
    });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('the remote could not be reached');
  });
});
