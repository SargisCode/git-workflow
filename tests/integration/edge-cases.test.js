import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemp, createRemote, createRepo, git, run, scriptedUi, tempDir } from '../helpers/repo.js';
import { WorkflowHome } from '../../src/config/home.js';

afterEach(cleanupTemp);

/**
 * Edge cases found in the review of add / commit / push: sparse checkouts, hooks that
 * stash or reformat, a locked index, moved repositories, path matching (case, glob
 * characters, nested components), submodules, merges and tags.
 */
const FILES = {
  'front/a.txt': '1\n',
  'front/b.txt': '1\n',
  'back/a.txt': '1\n',
  'back/b.txt': '1\n',
  'infra/a.txt': '1\n',
};
const AREAS = { front: { paths: ['front/'] }, back: { paths: ['back/'] }, infra: { paths: ['infra/'] } };
const isolated = (extra = {}) => createRepo({ files: FILES, config: { areas: AREAS, staging: { mode: 'isolated' }, ...extra } });
const shared = () => createRepo({ files: FILES, config: { areas: AREAS } });
const SHELL = { ...process.env, GIT_WORKFLOW_SHELL: 'zsh' };
const add = (repo, ...args) => run(['add', ...args], { cwd: repo.dir, env: SHELL });
const commit = (repo, area, extra = []) =>
  run(['commit', '--area', area, '-t', 'fix', '-m', 'x', '--yes', ...extra], { cwd: repo.dir });
const committed = (repo) => repo.git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort();

function hook(repo, name, script) {
  const file = path.join(repo.dir, '.git/hooks', name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

describe('sparse checkout', () => {
  it('never stages files outside the sparse cone as deletions, and keeps skip-worktree bits', async () => {
    const repo = isolated();
    repo.git(['sparse-checkout', 'set', '--no-cone', '/front/', '/infra/']);
    expect(existsSync(path.join(repo.dir, 'back/a.txt'))).toBe(false);
    repo.write('front/a.txt', '2\n');

    expect((await run(['stage', 'back/'], { cwd: repo.dir })).output).toContain('No changes in back/');
    expect((await add(repo, 'front/')).code).toBe(0);
    expect((await commit(repo, 'front')).code).toBe(0);

    expect(committed(repo)).toEqual(['front/a.txt']);
    expect(repo.git(['ls-files', '-t', 'back/']).split('\n').every((line) => line.startsWith('S '))).toBe(true);
    expect(repo.git(['status', '--porcelain'])).toBe('');
  });
});

describe('hooks', () => {
  /** What the pre-commit framework does: hide unstaged changes, run hooks, restore them. */
  const STASHING_HOOK = [
    'patch=$(mktemp)',
    'git diff --binary --no-color --no-ext-diff > "$patch"',
    'if [ -s "$patch" ]; then git checkout -- . ; fi',
    'if [ -s "$patch" ]; then git apply "$patch" || exit 1; fi',
    'rm -f "$patch"',
  ].join('\n');

  for (const mode of ['isolated', 'shared']) {
    it(`a hook that stashes "unstaged" changes leaves other components' work intact (${mode})`, async () => {
      const repo = mode === 'isolated' ? isolated() : shared();
      hook(repo, 'pre-commit', STASHING_HOOK);
      repo.write('back/a.txt', '2\n');
      repo.write('front/a.txt', 'front work\n');
      repo.write('infra/a.txt', 'infra work\n');
      repo.write('front/new.txt', 'untracked\n');
      if (mode === 'isolated') await add(repo, 'back/', 'front/a.txt');
      else repo.git(['add', 'back', 'front/a.txt']);

      expect((await commit(repo, 'back')).code).toBe(0);

      expect(committed(repo)).toEqual(['back/a.txt']);
      expect(repo.read('front/a.txt')).toBe('front work\n');
      expect(repo.read('infra/a.txt')).toBe('infra work\n');
      expect(repo.read('front/new.txt')).toBe('untracked\n');
    });
  }

  it('reports files a hook added from outside the component instead of claiming "only <component>"', async () => {
    const repo = isolated();
    hook(repo, 'pre-commit', 'echo formatted > front/b.txt\ngit add front/b.txt');
    repo.write('back/a.txt', '2\n');
    await add(repo, 'back/');

    const result = await commit(repo, 'back');

    expect(result.code).toBe(0);
    expect(committed(repo)).toEqual(['back/a.txt', 'front/b.txt']);
    expect(result.output).toContain('A hook added 1 file(s) that were not in the "back" staging area to this commit: front/b.txt');
  });

  it('a locked .git/index after the commit: waits for it, or prints the exact repair command', async () => {
    const repo = isolated();
    // Released after 0.5 s: the alignment waits and succeeds.
    hook(repo, 'post-commit', 'touch .git/index.lock\n(sleep 0.5; rm -f .git/index.lock) >/dev/null 2>&1 &');
    repo.write('back/a.txt', '2\n');
    await add(repo, 'back/');
    const waited = await commit(repo, 'back');
    expect(waited.output).not.toContain('index.lock');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(repo.git(['status', '--porcelain'])).toBe('');

    // Never released: the commit stands, and the message says exactly how to align.
    hook(repo, 'post-commit', 'touch .git/index.lock');
    repo.write('back/b.txt', '2\n');
    await add(repo, 'back/');
    const locked = await commit(repo, 'back');
    expect(locked.code).toBe(0);
    expect(locked.output).toContain('could not be updated (another Git process holds .git/index.lock)');
    const printed = /command git (-C .+ --literal-pathspecs reset -q -- back\/b\.txt)/.exec(locked.output);
    expect(printed, locked.output).not.toBeNull();
    // Repair exactly as printed once the lock is gone, from a subdirectory: -C <root> makes
    // the root-relative path work there too.
    rmSync(path.join(repo.dir, '.git/index.lock'));
    const repaired = spawnSync('sh', ['-c', `git ${printed[1]}`], { cwd: path.join(repo.dir, 'front'), encoding: 'utf8' });
    expect(repaired.status, repaired.stderr).toBe(0);
    expect(repo.git(['status', '--porcelain'])).toBe('');
  });
});

describe('moved repository', () => {
  it('the error names the old registration; "register --from" keeps its settings and staged changes', async () => {
    const repo = isolated();
    const name = path.basename(repo.configFile(), '.conf');
    repo.write('back/a.txt', '2\n');
    await add(repo, 'back/');
    const moved = path.join(path.dirname(repo.dir), 'moved here');
    renameSync(repo.dir, moved);

    const before = await run(['staged'], { cwd: moved });
    expect(before.code).toBe(2);
    expect(before.output).toContain(`--from ${name}`);

    const result = await run(['repo', 'register', '--from', name, '--yes'], { cwd: moved });
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Staged changes kept for: back');
    expect(readFileSync(repo.configFile(), 'utf8')).toContain(`path:${moved}`);
    const staged = JSON.parse((await run(['staged', '--json'], { cwd: moved })).output);
    expect(staged.areas.find((area) => area.name === 'back').files.map((file) => file.path)).toEqual(['back/a.txt']);

    const again = await run(['repo', 'register', '--from', name, '--yes'], { cwd: moved });
    expect(again.code).not.toBe(0);
  });

  it('also keeps staging areas created before their owner was recorded', async () => {
    const repo = isolated();
    const name = path.basename(repo.configFile(), '.conf');
    repo.write('back/a.txt', '2\n');
    await add(repo, 'back/');
    // What an older version left behind: no repository.json in the staging directory.
    const staging = path.join(new WorkflowHome(process.env).stateDir, 'staging');
    for (const dir of readdirSync(staging)) rmSync(path.join(staging, dir, 'repository.json'), { force: true });
    const moved = path.join(path.dirname(repo.dir), 'moved old');
    renameSync(repo.dir, moved);

    const result = await run(['repo', 'register', '--from', name, '--yes'], { cwd: moved });
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Staged changes kept for: back');
  });

  it('asks before moving the registration; declining changes nothing', async () => {
    const repo = isolated();
    const name = path.basename(repo.configFile(), '.conf');
    const moved = path.join(path.dirname(repo.dir), 'moved ask');
    renameSync(repo.dir, moved);
    const ui = scriptedUi({ confirmMoveRegistration: false });
    const result = await run(['repo', 'register', '--from', name], { cwd: moved, ui });
    expect(result.code).not.toBe(0);
    expect(ui.called('confirmMoveRegistration')).toHaveLength(1);
    expect(readFileSync(repo.configFile(), 'utf8')).not.toContain(`path:${moved}`);
  });

  it("keeps a linked worktree's staged changes and says how to repair the worktree", async () => {
    const repo = isolated();
    const name = path.basename(repo.configFile(), '.conf');
    const worktree = path.join(tempDir(), 'wt');
    repo.git(['worktree', 'add', '-q', '-b', 'wt', worktree]);
    writeFileSync(path.join(worktree, 'back/a.txt'), 'worktree\n');
    expect((await run(['stage', 'back/'], { cwd: worktree })).code).toBe(0);
    const moved = path.join(path.dirname(repo.dir), 'moved wt');
    renameSync(repo.dir, moved);

    const result = await run(['repo', 'register', '--from', name, '--yes'], { cwd: moved });
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('back (worktree ');
    expect(result.output).toContain('worktree repair');

    git(moved, ['worktree', 'repair']);
    const staged = JSON.parse((await run(['staged', '--json'], { cwd: worktree })).output);
    expect(staged.areas.find((area) => area.name === 'back').files.map((file) => file.path)).toEqual(['back/a.txt']);
  });

  it('a linked worktree inside the moved directory moves with it', async () => {
    const repo = isolated();
    const name = path.basename(repo.configFile(), '.conf');
    repo.git(['worktree', 'add', '-q', '-b', 'inner', '.inner']);
    writeFileSync(path.join(repo.dir, '.inner/back/a.txt'), 'inner\n');
    expect((await run(['stage', 'back/'], { cwd: path.join(repo.dir, '.inner') })).code).toBe(0);
    const moved = path.join(path.dirname(repo.dir), 'moved inner');
    renameSync(repo.dir, moved);

    const result = await run(['repo', 'register', '--from', name, '--yes'], { cwd: moved });
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain(`back (worktree ${path.join(moved, '.inner')})`);
    expect(result.output).toContain(`worktree repair '${path.join(moved, '.inner')}'`);

    git(moved, ['worktree', 'repair', path.join(moved, '.inner')]);
    const staged = JSON.parse((await run(['staged', '--json'], { cwd: path.join(moved, '.inner') })).output);
    expect(staged.areas.find((area) => area.name === 'back').files.map((file) => file.path)).toEqual(['back/a.txt']);
  });

  it('refuses settings options together with --from', async () => {
    const repo = isolated();
    const name = path.basename(repo.configFile(), '.conf');
    const moved = path.join(path.dirname(repo.dir), 'moved opts');
    renameSync(repo.dir, moved);
    const result = await run(['repo', 'register', '--from', name, '--area', 'web=web/'], { cwd: moved });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('cannot be combined with --area');
    expect(readFileSync(repo.configFile(), 'utf8')).not.toContain(`path:${moved}`);
  });
});

describe('component paths', () => {
  it('warns about an area path that matches nothing, e.g. a case difference', async () => {
    const repo = createRepo({ files: FILES, config: null });
    const result = await run(
      ['repo', 'register', '--yes', '--no-detect', '--area', 'Front=Front/', '--area', 'back=back/', '--area', 'later=later/'],
      { cwd: repo.dir },
    );
    expect(result.code, result.output).toBe(0);
    expect(result.output).toMatch(/Area "Front": path "Front\/" matches no file/);
    expect(result.output).toMatch(/Area "later": path "later\/" matches no file .*created later/);
    expect(result.output).not.toContain('Area "back"');
  });

  it('"literal:" matches a file whose name contains glob characters, and only that file', async () => {
    const repo = createRepo({
      files: { 'cfg/a[1].txt': '1\n', 'cfg/a1.txt': '1\n' },
      config: { areas: { special: { paths: ['literal:cfg/a[1].txt'] }, cfg: { paths: ['cfg/'] } } },
    });
    repo.write('cfg/a1.txt', '2\n');
    repo.git(['add', 'cfg/a1.txt']);
    expect((await run(['commit', '-t', 'fix', '-m', 'x', '--yes'], { cwd: repo.dir })).code).toBe(0);
    expect(repo.lastMessage()).toBe('fix(cfg): x');
  });

  it('nested components: the most specific one wins when staging, committing and pushing', async () => {
    const repo = createRepo({
      files: { ...FILES, 'front/shared/u.ts': '1\n' },
      config: { areas: { front: { paths: ['front/'] }, shared: { paths: ['front/shared/'] } }, staging: { mode: 'isolated' } },
    });
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.write('front/shared/u.ts', '2\n');
    repo.write('front/a.txt', '2\n');

    expect((await add(repo, 'front/')).code).toBe(0);
    expect((await commit(repo, 'shared')).code).toBe(0);
    expect(committed(repo)).toEqual(['front/shared/u.ts']);
    expect((await commit(repo, 'front')).code).toBe(0);
    expect(committed(repo)).toEqual(['front/a.txt']);

    const ui = scriptedUi({ selectPushComponent: 'shared', confirmComponentPush: true });
    await run(['push'], { cwd: repo.dir, ui });
    expect(ui.called('selectPushComponent')[0].options.components.map((c) => [c.name, c.count])).toEqual([
      ['front', 1],
      ['shared', 1],
    ]);
    expect(git(remote, ['log', '-1', '--format=%s', 'main'])).toBe('fix(shared): x');
  });
});

describe('submodules', () => {
  it('a submodule pointer inside a component is staged and committed with it', async () => {
    const lib = createRepo({ files: { 'x.txt': '1\n' }, config: null });
    const repo = isolated();
    repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.dir, 'front/lib']);
    repo.git(['commit', '-q', '-m', 'add lib']);
    git(path.join(repo.dir, 'front/lib'), ['commit', '-q', '--allow-empty', '-m', 'inner']);
    repo.write('back/a.txt', '2\n');

    await add(repo, 'front/', 'back/');
    const result = await run(['commit', '--area', 'front', '-t', 'chore', '-m', 'bump', '--yes'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    expect(committed(repo)).toEqual(['front/lib']);
    expect(repo.git(['status', '--porcelain'])).toBe(' M back/a.txt');
  });
});

describe('push', () => {
  function withRemote() {
    const repo = shared();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    return { repo, remote };
  }
  const change = (repo, file, message) => {
    repo.write(file, `${Math.random()}\n`);
    repo.git(['commit', '-q', '-am', message]);
  };

  it('a merge from "git pull" is named as a dependency', async () => {
    const { repo, remote } = withRemote();
    const other = tempDir('gw-other-');
    git(other, ['clone', '-q', remote, '.']);
    writeFileSync(path.join(other, 'infra/a.txt'), 'theirs\n');
    git(other, ['commit', '-qam', 'fix(infra): theirs']);
    git(other, ['push', '-q']);
    change(repo, 'front/a.txt', 'feat(front): b');
    repo.git(['pull', '-q', '--no-rebase', '--no-edit']);
    change(repo, 'back/a.txt', 'feat(back): c');

    const result = await run(['push', '--yes', '--area', 'back'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('merge commit (1)');
  });

  it('push.followTags sends only tags on the published commits', async () => {
    const { repo, remote } = withRemote();
    repo.git(['config', 'push.followTags', 'true']);
    change(repo, 'front/a.txt', 'feat(front): b');
    repo.git(['tag', '-a', 'v1', '-m', 'v1']);
    change(repo, 'back/a.txt', 'feat(back): c');
    repo.git(['tag', '-a', 'v2', '-m', 'v2']);

    expect((await run(['push', '--yes', '--area', 'front'], { cwd: repo.dir })).code).toBe(0);

    expect(git(remote, ['tag'])).toBe('v1');
  });
});

describe('doctor', () => {
  it('warns about exported GIT_INDEX_FILE / GIT_DIR', async () => {
    const repo = shared();
    const result = await run(['doctor'], { cwd: repo.dir, env: { ...process.env, GIT_INDEX_FILE: '/tmp/other-index' } });
    expect(result.output).toMatch(/Git environment\s+GIT_INDEX_FILE=\/tmp\/other-index/);
  });
});

describe('review fixes', () => {
  it('a component named "repository" survives a move (the owner record has its own file name)', async () => {
    const repo = createRepo({
      files: { ...FILES, 'repository/x.txt': '1\n' },
      config: { areas: { ...AREAS, repository: { paths: ['repository/'] } }, staging: { mode: 'isolated' } },
    });
    const name = path.basename(repo.configFile(), '.conf');
    repo.write('repository/x.txt', '2\n');
    await add(repo, 'repository/');
    const moved = path.join(path.dirname(repo.dir), 'moved');
    renameSync(repo.dir, moved);

    expect((await run(['repo', 'register', '--from', name, '--yes'], { cwd: moved })).code).toBe(0);
    const result = await run(['commit', '--area', 'repository', '-t', 'fix', '-m', 'x', '--yes'], { cwd: moved });

    expect(result.code, result.output).toBe(0);
    expect(git(moved, ['show', '--name-only', '--format=', 'HEAD'])).toBe('repository/x.txt');
  });

  it('a registration that names the .git directory still keeps the staged changes after a move', async () => {
    const repo = isolated();
    repo.writeConfig({ areas: AREAS, staging: { mode: 'isolated' } }, { matches: [`path:${repo.dir}/.git`] });
    const name = path.basename(repo.configFile(), '.conf');
    repo.write('back/a.txt', '2\n');
    await add(repo, 'back/');
    const moved = path.join(path.dirname(repo.dir), 'moved');
    renameSync(repo.dir, moved);

    const result = await run(['repo', 'register', '--from', name, '--yes'], { cwd: moved });

    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Staged changes kept for: back');
  });

  it('an explicit path inside a nested component stays with the component that names it', async () => {
    const repo = createRepo({
      files: { ...FILES, 'front/shared/special.js': '1\n', 'front/shared/u.js': '1\n' },
      config: {
        areas: { front: { paths: ['front/', 'front/shared/special.js'] }, shared: { paths: ['front/shared/'] } },
        staging: { mode: 'isolated' },
      },
    });
    repo.write('front/shared/special.js', '2\n');
    repo.write('front/shared/u.js', '2\n');
    repo.write('front/a.txt', '2\n');

    expect((await add(repo, 'front/')).code).toBe(0);
    const staged = JSON.parse((await run(['staged', '--json'], { cwd: repo.dir })).output);
    const files = (name) => staged.areas.find((area) => area.name === name).files.map((file) => file.path).sort();
    expect(files('front')).toEqual(['front/a.txt', 'front/shared/special.js']);
    expect(files('shared')).toEqual(['front/shared/u.js']);
  });

  it('the "git add ." preview shows the exact files when a nested component is left out', async () => {
    const repo = createRepo({
      files: { ...FILES, 'front/shared/u.js': '1\n' },
      config: { areas: { front: { paths: ['front/'] }, shared: { paths: ['front/shared/'] } } },
    });
    repo.write('front/a.txt', '2\n');
    repo.write('front/shared/u.js', '2\n');
    const ui = scriptedUi({ selectArea: 'front', confirmStaging: false });

    await run(['add', '.'], { cwd: repo.dir, ui });

    expect(ui.called('showStagingPreview')[0].options.paths).toEqual(['front/a.txt']);
  });

  it('doctor also warns about GIT_COMMON_DIR', async () => {
    const repo = shared();
    const result = await run(['doctor'], { cwd: repo.dir, env: { ...process.env, GIT_COMMON_DIR: '/tmp/elsewhere' } });
    expect(result.output).toMatch(/Git environment\s+GIT_COMMON_DIR=\/tmp\/elsewhere/);
  });
});

describe('commit questions for chosen files', () => {
  it('files outside every area: the commit type is asked first, then the scope with "no scope" first', async () => {
    const repo = createRepo({ files: FILES, config: { areas: AREAS } });
    repo.write('index.js', 'x\n');
    repo.write('main.js', 'y\n');
    repo.git(['add', 'index.js', 'main.js']);
    const ui = scriptedUi({ selectCommitType: 'feat', selectScope: null, inputDescription: 'entry points', confirmCommit: 'yes' });

    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    const order = ui.calls.map((call) => call.name).filter((name) => ['selectCommitType', 'selectScope'].includes(name));
    expect(order).toEqual(['selectCommitType', 'selectScope']);
    expect(ui.called('selectScope')[0].options.kind).toBe('unassigned');
    expect(repo.lastMessage()).toBe('feat: entry points');
  });
});
