import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemp, createRemote, createRepo, git, run, scriptedUi, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

/**
 * Component-based "git push", against a local bare remote. Component names come only from
 * this configuration; the code knows none of them.
 */
const CONFIG = {
  areas: {
    front: { paths: ['front/'] },
    back: { paths: ['back/'] },
    infra: { paths: ['infra/'] },
    docks: { paths: ['docks/'] },
  },
};
const FILES = {
  'front/app.ts': '1\n',
  'back/api.ts': '1\n',
  'infra/main.tf': '1\n',
  'docks/Dockerfile': '1\n',
  'README.md': '1\n',
};

function setup() {
  const repo = createRepo({ files: FILES, config: CONFIG });
  const remote = createRemote();
  repo.git(['remote', 'add', 'origin', remote]);
  repo.git(['push', '-q', '-u', 'origin', 'main']);
  return { repo, remote };
}

/** One native commit changing the given files; returns its id. */
function commit(repo, files, message) {
  for (const file of files) repo.write(file, `${message} ${Math.random()}\n`);
  repo.git(['add', '--', ...files]);
  repo.git(['commit', '-q', '-m', message]);
  return repo.head();
}

const remoteHead = (remote) => git(remote, ['rev-parse', 'main']);
const names = (ui) => ui.called('selectPushComponent')[0].options.components.map((c) => [c.name, c.count]);

describe('git push — one component at a time', () => {
  it('lists the components with unpushed commits in configuration order and pushes only the first one chosen', async () => {
    const { repo, remote } = setup();
    const base = repo.head();
    const b = commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    commit(repo, ['infra/main.tf'], 'feat(infra): d');
    const e = commit(repo, ['infra/main.tf'], 'feat(infra): e');

    const ui = scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true });
    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    expect(names(ui)).toEqual([['front', 1], ['back', 1], ['infra', 2]]);
    const plan = ui.called('showComponentPushPlan')[0].options.plan;
    expect(plan.dependencies).toEqual([]);
    expect(ui.called('confirmComponentPush')[0].options).toEqual({ dependencies: false, count: 1 });
    // Remote moved exactly to the front commit; the rest stays local.
    expect(remoteHead(remote)).toBe(b);
    expect(git(remote, ['rev-parse', 'main^'])).toBe(base);
    expect(repo.git(['rev-parse', 'origin/main'])).toBe(b);
    expect(repo.head()).toBe(e);
    expect(repo.git(['rev-list', '--count', 'origin/main..HEAD'])).toBe('3');
    expect(result.output).toContain('Still unpushed: back (1), infra (2)');
  });

  it('a component behind other unpushed commits: lists the dependencies, asks, and never claims to push it alone', async () => {
    const { repo, remote } = setup();
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    const d = commit(repo, ['infra/main.tf'], 'feat(infra): d');

    const ui = scriptedUi({ selectPushComponent: 'infra', confirmComponentPush: true });
    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    const menu = ui.called('selectPushComponent')[0].options.components;
    expect(menu.find((c) => c.name === 'infra')).toMatchObject({
      count: 1,
      dependencyCount: 2,
      dependencyGroups: [{ label: 'front', count: 1 }, { label: 'back', count: 1 }],
    });
    expect(menu.find((c) => c.name === 'front').dependencyCount).toBe(0);
    expect(ui.called('confirmComponentPush')[0].options).toEqual({ dependencies: true, count: 3 });
    expect(remoteHead(remote)).toBe(d);
    expect(result.output).toContain('Pushed infra (1 commit(s)) together with the 2 commit(s) it depends on: front (1), back (1)');
    expect(result.output).toContain('Nothing is left to push.');
  });

  it('Cancel (menu or confirmation) changes nothing locally or remotely', async () => {
    const { repo, remote } = setup();
    repo.write('docks/Dockerfile', 'staged\n');
    repo.git(['add', 'docks/Dockerfile']);
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    repo.write('README.md', 'unstaged\n');
    const before = {
      remote: remoteHead(remote),
      head: repo.head(),
      tracking: repo.git(['rev-parse', 'origin/main']),
      index: repo.index(),
      status: repo.git(['status', '--porcelain']),
    };
    const snapshot = () => ({
      remote: remoteHead(remote),
      head: repo.head(),
      tracking: repo.git(['rev-parse', 'origin/main']),
      index: repo.index(),
      status: repo.git(['status', '--porcelain']),
    });

    const atMenu = await run(['push'], { cwd: repo.dir, ui: scriptedUi({ selectPushComponent: 'cancel' }) });
    expect(atMenu.code).toBe(3);
    expect(snapshot()).toEqual(before);

    const atConfirm = await run(['push'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectPushComponent: 'back', confirmComponentPush: false }),
    });
    expect(atConfirm.code).toBe(3);
    expect(atConfirm.output).toContain('Push cancelled. Nothing was pushed.');
    expect(snapshot()).toEqual(before);
  });

  it('pushes the remaining components one after another; remote and local histories end up identical', async () => {
    const { repo, remote } = setup();
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    commit(repo, ['front/app.ts'], 'feat(front): d');
    commit(repo, ['docks/Dockerfile'], 'build(docks): e');
    const history = repo.git(['rev-list', 'HEAD']);

    // back first: the earlier front commit "b" is a dependency, the later "d" stays local.
    const first = scriptedUi({ selectPushComponent: 'back', confirmComponentPush: true });
    await run(['push'], { cwd: repo.dir, ui: first });
    expect(names(first)).toEqual([['front', 2], ['back', 1], ['docks', 1]]);
    expect(git(remote, ['log', '--format=%s', 'main', '-2'])).toBe('feat(back): c\nfeat(front): b');

    const second = scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true });
    const pushed = await run(['push'], { cwd: repo.dir, ui: second });
    expect(names(second)).toEqual([['front', 1], ['docks', 1]]);
    expect(pushed.output).toContain('Still unpushed: docks (1)');

    // One component left: the normal confirmation, no menu.
    const third = scriptedUi({ confirmPush: true });
    await run(['push'], { cwd: repo.dir, ui: third });
    expect(third.called('selectPushComponent')).toEqual([]);

    expect(git(remote, ['rev-list', 'main'])).toBe(history);
    expect(repo.git(['rev-list', 'HEAD'])).toBe(history); // history never rewritten
    expect((await run(['push'], { cwd: repo.dir, ui: scriptedUi() })).output).toContain('Nothing to push');
  });

  it('commits shared by several components and commits outside every component are shown as such', async () => {
    const { repo, remote } = setup();
    const shared = commit(repo, ['front/app.ts', 'back/api.ts'], 'feat: shared');
    commit(repo, ['README.md'], 'docs: readme');
    commit(repo, ['back/api.ts'], 'fix(back): x');

    const ui = scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true });
    await run(['push'], { cwd: repo.dir, ui });

    expect(names(ui)).toEqual([['front', 1], ['back', 2], [':other', 1]]);
    expect(ui.called('selectPushComponent')[0].options.components[2].label).toBe('(other commits)');
    const plan = ui.called('showComponentPushPlan')[0].options.plan;
    expect(plan.shared.map((entry) => [entry.commit.sha, entry.others])).toEqual([[shared, ['back']]]);
    expect(remoteHead(remote)).toBe(shared);

    const other = scriptedUi({ selectPushComponent: ':other', confirmComponentPush: true });
    await run(['push'], { cwd: repo.dir, ui: other });
    expect(git(remote, ['log', '-1', '--format=%s', 'main'])).toBe('docs: readme');
  });
});

describe('git push — components without a terminal', () => {
  it('never pushes everything implicitly: --yes needs --area or --all', async () => {
    const { repo, remote } = setup();
    const before = remoteHead(remote);
    commit(repo, ['front/app.ts'], 'feat(front): b');
    const c = commit(repo, ['back/api.ts'], 'feat(back): c');

    const refused = await run(['push', '--yes'], { cwd: repo.dir });
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('belong to 2 components (front, back)');
    expect(refused.output).toContain('--area <component>');
    expect(remoteHead(remote)).toBe(before);

    const unknown = await run(['push', '--yes', '--area', 'nope'], { cwd: repo.dir });
    expect(unknown.output).toContain('Unknown component "nope"');
    const empty = await run(['push', '--yes', '--area', 'docks'], { cwd: repo.dir });
    expect(empty.output).toContain('"docks" has no unpushed commits');
    expect(remoteHead(remote)).toBe(before);

    const back = await run(['push', '--yes', '--area', 'back'], { cwd: repo.dir });
    expect(back.code, back.output).toBe(0);
    expect(back.output).toContain('Also publishing 1 dependent commit(s): front (1)');
    expect(remoteHead(remote)).toBe(c);
  });

  it('--all pushes every commit, as plain "git push" does', async () => {
    const { repo, remote } = setup();
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    expect((await run(['push', '--yes', '--all'], { cwd: repo.dir })).code).toBe(0);
    expect(remoteHead(remote)).toBe(repo.head());
  });
});

describe('git push — component push failures', () => {
  it('a remote that moved on (stale local view) rejects the push; nothing is forced or rewritten', async () => {
    const { repo, remote } = setup();
    const other = tempDir('gw-other-');
    git(other, ['clone', '-q', remote, '.']);
    writeFileSync(path.join(other, 'README.md'), 'someone else\n');
    git(other, ['commit', '-qam', 'docs: other']);
    git(other, ['push', '-q']);
    const theirs = remoteHead(remote);
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    const head = repo.head();

    const result = await run(['push'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true }),
    });

    expect(result.code).not.toBe(0);
    expect(result.output).toContain('Push rejected');
    expect(result.output).toContain('never force-pushes');
    expect(remoteHead(remote)).toBe(theirs);
    expect(repo.head()).toBe(head);
  });

  it('a known divergence is refused before any menu', async () => {
    const { repo, remote } = setup();
    const other = tempDir('gw-other-');
    git(other, ['clone', '-q', remote, '.']);
    writeFileSync(path.join(other, 'README.md'), 'someone else\n');
    git(other, ['commit', '-qam', 'docs: other']);
    git(other, ['push', '-q']);
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    repo.git(['fetch', '-q']);
    const ui = scriptedUi();

    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.output).toContain('have diverged');
    expect(ui.called('selectPushComponent')).toEqual([]);
  });

  it('a hook rejecting the push leaves the remote unchanged', async () => {
    const { repo, remote } = setup();
    const before = remoteHead(remote);
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');
    writeFileSync(path.join(repo.dir, '.git/hooks/pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const result = await run(['push'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true }),
    });

    expect(result.code).not.toBe(0);
    expect(result.output).toContain('Push failed');
    expect(remoteHead(remote)).toBe(before);
  });

  it('refuses a component push when Git cannot resolve where "git push" goes (upstream with another name)', async () => {
    const { repo, remote } = setup();
    const before = remoteHead(remote);
    // "feature" tracks origin/main: with push.default=simple, native "git push" refuses.
    repo.git(['switch', '-q', '-c', 'feature', '--track', 'origin/main']);
    commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');

    for (const args of [['push', '--yes', '--area', 'front'], ['push']]) {
      const ui = scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true });
      const result = await run(args, { cwd: repo.dir, ui });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('push.default');
      expect(ui.called('selectPushComponent')).toHaveLength(0);
    }
    expect(remoteHead(remote)).toBe(before);
    expect(git(remote, ['branch', '--list', 'feature'])).toBe('');
  });

  it('pushes a component to the @{push} branch when push.default=upstream maps it to another name', async () => {
    const { repo, remote } = setup();
    repo.git(['switch', '-q', '-c', 'feature', '--track', 'origin/main']);
    repo.git(['config', 'push.default', 'upstream']);
    const b = commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');

    const result = await run(['push', '--yes', '--area', 'front'], { cwd: repo.dir });
    expect(result.code, result.output).toBe(0);
    expect(remoteHead(remote)).toBe(b);
  });

  it('with a merged local branch, publishes and lists only the ancestors of the chosen commit', async () => {
    const { repo, remote } = setup();
    // side: c (back) and d (infra); main: b (front); then main merges side.
    repo.git(['switch', '-q', '-c', 'side']);
    const c = commit(repo, ['back/api.ts'], 'feat(back): c');
    const d = commit(repo, ['infra/main.tf'], 'feat(infra): d');
    repo.git(['switch', '-q', 'main']);
    const b = commit(repo, ['front/app.ts'], 'feat(front): b');
    repo.git(['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);

    for (const [component, tip, pushed] of [['front', b, [b]], ['infra', d, [c, d]]]) {
      const ui = scriptedUi({ selectPushComponent: component, confirmComponentPush: false });
      const result = await run(['push'], { cwd: repo.dir, ui });
      expect(result.code).not.toBe(0); // cancelled at the confirmation: nothing pushed
      const { plan } = ui.called('showComponentPushPlan')[0].options;
      expect(plan.tip.sha).toBe(tip);
      expect(plan.published.map((commit) => commit.sha).sort()).toEqual([...pushed].sort());
    }

    const ui = scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true });
    const result = await run(['push'], { cwd: repo.dir, ui });
    expect(result.code, result.output).toBe(0);
    expect(remoteHead(remote)).toBe(b);
    expect(result.output).not.toContain('depends on');
    expect(result.output).toContain('back (1)');
  });

  it('a new branch without upstream: pushes the chosen component and then tracks the remote branch', async () => {
    const { repo, remote } = setup();
    repo.git(['switch', '-q', '-c', 'feature/x']);
    const b = commit(repo, ['front/app.ts'], 'feat(front): b');
    commit(repo, ['back/api.ts'], 'feat(back): c');

    const ui = scriptedUi({ selectPushComponent: 'front', confirmComponentPush: true, confirmSetUpstream: true });
    const result = await run(['push'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    expect(names(ui)).toEqual([['front', 1], ['back', 1]]);
    expect(git(remote, ['rev-parse', 'feature/x'])).toBe(b);
    expect(repo.git(['rev-parse', '--abbrev-ref', '@{upstream}'])).toBe('origin/feature/x');
    expect(repo.git(['rev-list', '--count', '@{upstream}..HEAD'])).toBe('1');
  });
});
