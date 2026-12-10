import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COMMIT_TYPES } from '../../src/config/defaults.js';
import { cleanupTemp, createRepo, run, scriptedUi, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

/** Repository with the backend area staged through the workflow. */
async function stagedBackend(options) {
  const repo = createRepo(options);
  repo.write('backend/server.js', 'export const server = 2;\n');
  const added = await run(['add', '.'], {
    cwd: repo.dir,
    ui: scriptedUi({ selectArea: 'backend', confirmStaging: true }),
  });
  expect(added.code).toBe(0);
  return repo;
}

function installHook(repo, name, script) {
  repo.write(path.join('.git', 'hooks', name), `#!/bin/sh\n${script}\n`);
  chmodSync(path.join(repo.dir, '.git', 'hooks', name), 0o755);
}

const commitUi = (answers) => scriptedUi({ confirmCommit: 'yes', ...answers });

describe('git commit — definition of done', () => {
  it('detects the scope from the index and builds "fix(backend): authentication endpoint path"', async () => {
    const repo = await stagedBackend();
    const ui = commitUi({
      selectCommitType: 'fix',
      inputDescription: (options) => {
        expect(options).toMatchObject({ type: 'fix', scope: 'backend' });
        return 'authentication endpoint path';
      },
    });

    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(repo.lastMessage()).toBe('fix(backend): authentication endpoint path');
    expect(result.output).toContain('Detected scope: backend');
    expect(result.output).toMatch(
      /Created commit [0-9a-f]+: fix\(backend\): authentication endpoint path/,
    );
    expect(ui.called('selectScope')).toEqual([]);
    const analysis = ui.called('showStagedAnalysis')[0].options.analysis;
    expect(analysis.present.map((g) => [g.area.name, g.files.length])).toEqual([['backend', 1]]);
    expect(ui.called('showCommitPreview')[0].options.message.header).toBe(
      'fix(backend): authentication endpoint path',
    );
  });

  it('asks in order: analysis, type, description, preview, confirmation', async () => {
    const repo = await stagedBackend();
    const ui = commitUi({ selectCommitType: 'feat', inputDescription: 'x' });

    await run(['commit'], { cwd: repo.dir, ui });

    expect(ui.calls.map((call) => call.name)).toEqual([
      'showStagedAnalysis',
      'selectCommitType',
      'inputDescription',
      'showCommitPreview',
      'confirmCommit',
    ]);
  });
});

describe('git commit — scope from the index', () => {
  it('detects the scope even when the files were staged with native git', async () => {
    const repo = createRepo();
    repo.write('docs/guide.md', 'v2\n');
    repo.git(['add', 'docs/guide.md']);

    await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({ selectCommitType: 'docs', inputDescription: 'update installation guide' }),
    });

    expect(repo.lastMessage()).toBe('docs(docs): update installation guide');
  });

  it('never picks one of several areas: the user chooses', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', '2\n');
    repo.write('backend/server.js', '2\n');
    repo.write('backend/auth.js', '2\n');
    repo.git(['add', 'frontend', 'backend']);
    const ui = commitUi({
      selectScope: 'frontend',
      selectCommitType: 'feat',
      inputDescription: 'add user authentication',
    });

    // Two components combined on purpose: the scope is asked, never guessed.
    const result = await run(['commit', '--area', 'frontend', '--area', 'backend'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    const { options } = ui.called('selectScope')[0];
    expect(options.kind).toBe('multiple');
    expect(options.candidates.map((area) => area.name)).toEqual(['backend', 'frontend']);
    expect(options.others.map((area) => area.name)).toEqual(['package', 'docs']);
    expect(repo.lastMessage()).toBe('feat(frontend): add user authentication');
  });

  it('asks when some staged files are outside every area', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', '2\n');
    repo.write('README.md', '2\n');
    repo.git(['add', 'backend/server.js', 'README.md']);
    const ui = commitUi({
      selectScope: 'backend',
      selectCommitType: 'fix',
      inputDescription: 'x',
    });

    await run(['commit', '--path', 'backend/server.js', '--path', 'README.md'], { cwd: repo.dir, ui });

    expect(ui.called('selectScope')[0].options).toMatchObject({
      kind: 'multiple',
      unassignedCount: 1,
    });
  });

  it('offers a custom scope or a scope-less commit for files outside all areas', async () => {
    const repo = createRepo();
    repo.write('README.md', 'changed\n');
    repo.git(['add', 'README.md']);
    const ui = commitUi({
      selectScope: null,
      selectCommitType: 'fix',
      inputDescription: 'resolve validation error',
    });

    await run(['commit'], { cwd: repo.dir, ui });

    expect(ui.called('selectScope')[0].options.kind).toBe('unassigned');
    expect(repo.lastMessage()).toBe('fix: resolve validation error');
  });

  it('accepts a custom scope', async () => {
    const repo = createRepo();
    repo.write('README.md', 'changed\n');
    repo.git(['add', 'README.md']);

    await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({
        selectScope: 'readme',
        selectCommitType: 'docs',
        inputDescription: 'clarify setup',
      }),
    });

    expect(repo.lastMessage()).toBe('docs(readme): clarify setup');
  });

  it('uses a configured scope that differs from the area name', async () => {
    const repo = createRepo({
      config: { areas: { api: { paths: ['backend/'], scope: 'api-server' } } },
    });
    repo.write('backend/server.js', '2\n');
    repo.git(['add', 'backend']);

    await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({
        selectCommitType: 'refactor',
        inputDescription: 'simplify authentication service',
      }),
    });

    expect(repo.lastMessage()).toBe('refactor(api-server): simplify authentication service');
  });

  it('treats overlapping areas with one scope as detected, and with different scopes as ambiguous', async () => {
    const same = createRepo({
      config: {
        areas: {
          a: { paths: ['backend/'], scope: 'api' },
          b: { paths: ['backend/auth.js'], scope: 'api' },
        },
      },
    });
    same.write('backend/auth.js', '2\n');
    same.git(['add', 'backend']);
    const sameUi = commitUi({ selectCommitType: 'fix', inputDescription: 'x' });
    await run(['commit'], { cwd: same.dir, ui: sameUi });
    expect(same.lastMessage()).toBe('fix(api): x');

    const different = createRepo({
      config: { areas: { a: { paths: ['backend/'] }, b: { paths: ['backend/auth.js'] } } },
    });
    different.write('backend/auth.js', '2\n');
    different.git(['add', 'backend']);
    const ui = commitUi({ selectScope: 'b', selectCommitType: 'fix', inputDescription: 'x' });
    await run(['commit'], { cwd: different.dir, ui });
    expect(ui.called('selectScope')[0].options.candidates.map((a) => a.name)).toEqual(['a', 'b']);
  });

  it('supports --scope and --no-scope overrides', async () => {
    const repo = await stagedBackend();
    await run(['commit', '--type', 'fix', '--message', 'x', '--no-scope', '--yes'], {
      cwd: repo.dir,
    });
    expect(repo.lastMessage()).toBe('fix: x');

    repo.write('backend/auth.js', '3\n');
    repo.git(['add', 'backend']);
    await run(['commit', '--type', 'fix', '--message', 'y', '--scope', 'auth', '--yes'], {
      cwd: repo.dir,
    });
    expect(repo.lastMessage()).toBe('fix(auth): y');
  });
});

describe('git commit — types and suggestions', () => {
  it.each(DEFAULT_COMMIT_TYPES)('supports the "%s" type', async (type) => {
    const repo = await stagedBackend();

    const result = await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({ selectCommitType: type, inputDescription: 'do the thing' }),
    });

    expect(result.code).toBe(0);
    expect(repo.lastMessage()).toBe(`${type}(backend): do the thing`);
  });

  it('suggests a type from the staged files, with a reason, but lets the user choose', async () => {
    const repo = createRepo();
    repo.write('docs/guide.md', 'v2\n');
    repo.git(['add', 'docs']);
    const ui = commitUi({ selectCommitType: 'chore', inputDescription: 'x' });

    await run(['commit'], { cwd: repo.dir, ui });

    expect(ui.called('selectCommitType')[0].options.suggestion).toEqual({
      type: 'docs',
      reason: 'all 1 staged file are documentation',
    });
    expect(repo.lastMessage()).toBe('chore(docs): x');
  });

  it('suggests from the branch name, and makes no suggestion without evidence', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '-c', 'fix/login-redirect']);
    repo.write('backend/auth.js', '2\n');
    repo.git(['add', 'backend']);
    const ui = commitUi({ selectCommitType: 'fix', inputDescription: 'x' });
    await run(['commit'], { cwd: repo.dir, ui });
    expect(ui.called('selectCommitType')[0].options.suggestion?.type).toBe('fix');

    repo.git(['switch', '-q', '-c', 'work']);
    repo.write('backend/auth.js', '3\n');
    repo.git(['add', 'backend']);
    const plain = commitUi({ selectCommitType: 'fix', inputDescription: 'y' });
    await run(['commit'], { cwd: repo.dir, ui: plain });
    expect(plain.called('selectCommitType')[0].options.suggestion).toBeNull();
  });

  it('can turn suggestions off', async () => {
    const repo = createRepo({
      config: { areas: { docs: { paths: ['docs/'] } }, commit: { suggestType: false } },
    });
    repo.write('docs/guide.md', 'v2\n');
    repo.git(['add', 'docs']);
    const ui = commitUi({ selectCommitType: 'docs', inputDescription: 'x' });

    await run(['commit'], { cwd: repo.dir, ui });

    expect(ui.called('selectCommitType')[0].options.suggestion).toBeNull();
  });

  it('supports custom types with descriptions ("type = wip: Work in progress")', async () => {
    for (const config of [
      {
        areas: { backend: { paths: ['backend/'] } },
        commit: { types: [{ type: 'wip', description: 'Work in progress' }, 'fix'] },
      },
    ]) {
      const repo = createRepo({ config });
      repo.write('backend/server.js', '2\n');
      repo.git(['add', 'backend']);
      const ui = commitUi({ selectCommitType: 'wip', inputDescription: 'checkpoint' });

      await run(['commit'], { cwd: repo.dir, ui });

      expect(ui.called('selectCommitType')[0].options.types).toEqual([
        { type: 'wip', description: 'Work in progress' },
        { type: 'fix', description: 'Bug fix' },
      ]);
      expect(repo.lastMessage()).toBe('wip(backend): checkpoint');
    }
  });

  it('accepts a custom type from the menu but rejects malformed and (when disabled) unlisted types', async () => {
    const repo = await stagedBackend();
    await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({ selectCommitType: 'release', inputDescription: 'x' }),
    });
    expect(repo.lastMessage()).toBe('release(backend): x');

    repo.write('backend/auth.js', '3\n');
    repo.git(['add', 'backend']);
    const head = repo.head();
    const malformed = await run(['commit', '--type', 'Fix!', '--message', 'x', '--yes'], {
      cwd: repo.dir,
    });
    expect(malformed.code).toBe(2);
    expect(malformed.output).toContain('Invalid commit type "Fix!"');

    const strict = await stagedBackend({
      config: { areas: { backend: { paths: ['backend/'] } }, commit: { allowCustomType: false } },
    });
    const unlisted = await run(['commit', '--type', 'feature', '--message', 'x', '--yes'], {
      cwd: strict.dir,
    });
    expect(unlisted.code).toBe(2);
    expect(unlisted.output).toContain('Unknown commit type "feature"');
    expect(repo.head()).toBe(head);
  });
});

describe('git commit — message', () => {
  it('re-asks until the description is valid (empty, multi-line and prefixed input is refused)', async () => {
    const repo = await stagedBackend();
    const ui = commitUi({
      selectCommitType: 'fix',
      inputDescription: ({ validate }) => {
        expect(validate('')).toBe('The description cannot be empty.');
        expect(validate('   ')).toBe('The description cannot be empty.');
        expect(validate('line one\nline two')).toMatch(/single line/);
        expect(validate('fix(backend): x')).toMatch(/only the description/);
        expect(validate('  valid   text  ')).toBeNull();
        return 'valid text';
      },
    });

    await run(['commit'], { cwd: repo.dir, ui });

    expect(repo.lastMessage()).toBe('fix(backend): valid text');
  });

  it('refuses empty and multi-line --message values', async () => {
    const repo = await stagedBackend();
    for (const message of ['  ', 'one\ntwo']) {
      const result = await run(['commit', '--type', 'fix', '--message', message, '--yes'], {
        cwd: repo.dir,
      });
      expect(result.code).toBe(2);
    }
  });

  it('lets the user edit the description from the preview', async () => {
    const repo = await stagedBackend();
    const ui = commitUi({
      selectCommitType: 'fix',
      inputDescription: 'authentcation endpoint',
      confirmCommit: ['edit', 'yes'],
      editDraft: ({ draft }) => ({ ...draft, description: 'authentication endpoint path' }),
    });

    await run(['commit'], { cwd: repo.dir, ui });

    expect(repo.lastMessage()).toBe('fix(backend): authentication endpoint path');
    expect(ui.called('showCommitPreview')).toHaveLength(2);
  });

  it('marks breaking changes with "!" and a BREAKING CHANGE footer', async () => {
    const repo = await stagedBackend();
    const ui = commitUi({
      selectCommitType: 'feat',
      inputDescription: 'drop the v1 login endpoint',
      confirmCommit: ['edit', 'yes'],
      editDraft: ({ draft }) => ({
        ...draft,
        breaking: true,
        breakingDescription: 'clients must call /v2/login',
      }),
    });

    await run(['commit'], { cwd: repo.dir, ui });

    expect(repo.lastMessage()).toBe(
      'feat(backend)!: drop the v1 login endpoint\n\nBREAKING CHANGE: clients must call /v2/login',
    );
  });

  it('preserves a multi-line body and footer exactly', async () => {
    const repo = await stagedBackend();
    const body =
      'First paragraph line one\nline two\n\nSecond paragraph:\n  - indented item\n  - # not a comment';

    await run(
      [
        'commit',
        '--type',
        'fix',
        '--message',
        'handle expired tokens',
        '--body',
        body,
        '--footer',
        'Closes #42\nRefs: #7',
        '--yes',
      ],
      { cwd: repo.dir },
    );

    expect(repo.lastMessage()).toBe(
      `fix(backend): handle expired tokens\n\n${body}\n\nCloses #42\nRefs: #7`,
    );
  });

  it('skips the confirmation question when commit.confirm is false (preview still shown)', async () => {
    const repo = createRepo({
      config: { areas: { backend: { paths: ['backend/'] } }, commit: { confirm: false } },
    });
    repo.write('backend/server.js', '2\n');
    repo.git(['add', 'backend']);
    const ui = scriptedUi({ selectCommitType: 'fix', inputDescription: 'x' });

    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(ui.called('showCommitPreview')).toHaveLength(1);
  });
});

describe('git commit — staging inconsistencies', () => {
  it('lists every staged component in configuration order, never the last "git add" first', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', '2\n');
    repo.write('backend/server.js', '2\n');
    repo.write('docs/guide.md', '2\n');
    // Staged in this order; "docs" is the most recent "git add".
    for (const area of ['backend', 'frontend', 'docs']) {
      await run(['add', '.', '--area', area, '--yes'], { cwd: repo.dir });
    }

    const ui = commitUi({ selectComponent: 'frontend', selectCommitType: 'feat', inputDescription: 'x' });
    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    const offered = ui.called('selectComponent')[0].options;
    expect(offered.components.map((c) => [c.name, c.count])).toEqual([
      ['frontend', 1],
      ['backend', 1],
      ['docs', 1],
    ]);
    expect(offered).not.toHaveProperty('defaultValue');
    expect(ui.called('reviewInconsistencies')).toEqual([]);
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD'])).toBe('frontend/app.js');
    expect(repo.lastMessage()).toBe('feat(frontend): x');
    expect(repo.staged()).toEqual(['M\tbackend/server.js', 'M\tdocs/guide.md']);

    // Next time only the components still staged are offered; the developer picks the order.
    const next = commitUi({ selectComponent: 'docs', selectCommitType: 'docs', inputDescription: 'y' });
    await run(['commit'], { cwd: repo.dir, ui: next });
    expect(next.called('selectComponent')[0].options.components.map((c) => c.name)).toEqual(['backend', 'docs']);
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD'])).toBe('docs/guide.md');
    expect(repo.staged()).toEqual(['M\tbackend/server.js']);

    // One component left: it is committed without a menu.
    const last = commitUi({ selectCommitType: 'fix', inputDescription: 'z' });
    await run(['commit'], { cwd: repo.dir, ui: last });
    expect(last.called('selectComponent')).toEqual([]);
    expect(repo.lastMessage()).toBe('fix(backend): z');
    expect(repo.staged()).toEqual([]);
  });

  it('Cancel in the component menu commits nothing and changes nothing', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', '2\n');
    repo.write('backend/server.js', '2\n');
    repo.write('docs/guide.md', 'unstaged\n');
    repo.write('notes.txt', 'untracked\n');
    repo.git(['add', 'frontend', 'backend']);
    const head = repo.head();
    const index = repo.index();
    const status = repo.git(['status', '--porcelain', '--untracked-files=all']);

    const result = await run(['commit'], { cwd: repo.dir, ui: scriptedUi({ selectComponent: 'cancel' }) });

    expect(result.code).toBe(3);
    expect(repo.head()).toBe(head);
    expect(repo.index()).toBe(index);
    expect(repo.git(['status', '--porcelain', '--untracked-files=all'])).toBe(status);
  });

  it('files outside every component are offered as "(no component)", and --yes never mixes components', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', '2\n');
    repo.write('README.md', '2\n');
    repo.git(['add', 'backend', 'README.md']);

    const refused = await run(['commit', '-t', 'fix', '-m', 'x', '--yes'], { cwd: repo.dir });
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('belong to 2 components (backend, (no component))');
    expect(refused.output).toContain('--area <name>');

    const ui = commitUi({ selectComponent: ':no-component', selectScope: null, selectCommitType: 'docs', inputDescription: 'readme' });
    expect((await run(['commit'], { cwd: repo.dir, ui })).code).toBe(0);
    expect(ui.called('selectComponent')[0].options.components.map((c) => c.label)).toEqual(['backend', '(no component)']);
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD'])).toBe('README.md');
    expect(repo.staged()).toEqual(['M\tbackend/server.js']);
  });

  it('warns about staged files with further unstaged changes; cancel changes nothing', async () => {
    const repo = await stagedBackend();
    repo.write('backend/server.js', 'unstaged on top\n');
    const index = repo.index();
    const head = repo.head();

    const result = await run(['commit'], {
      cwd: repo.dir,
      ui: scriptedUi({ reviewInconsistencies: 'cancel' }),
    });

    expect(result.code).toBe(3);
    expect(repo.head()).toBe(head);
    expect(repo.index()).toBe(index);
    expect(repo.read('backend/server.js')).toBe('unstaged on top\n');
  });

  it('still prints the warning with --yes, then commits only the staged part', async () => {
    const repo = await stagedBackend();
    repo.write('backend/server.js', 'unstaged on top\n');
    const ui = scriptedUi();

    const result = await run(['commit', '--type', 'fix', '--message', 'x', '--yes'], {
      cwd: repo.dir,
      ui,
    });

    expect(result.code).toBe(0);
    expect(ui.called('showInconsistencies')[0].options.partial).toEqual(['backend/server.js']);
    expect(repo.git(['show', 'HEAD:backend/server.js'])).toBe('export const server = 2;');
    expect(repo.read('backend/server.js')).toBe('unstaged on top\n');
  });
});

describe('git commit — safety', () => {
  it('cancels without committing and keeps the index and selection', async () => {
    const repo = await stagedBackend();
    const head = repo.head();
    const index = repo.index();

    const result = await run(['commit'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectCommitType: 'fix', inputDescription: 'x', confirmCommit: 'cancel' }),
    });

    expect(result.code).toBe(3);
    expect(result.output).toContain('Commit cancelled. Your staged changes are untouched.');
    expect(repo.head()).toBe(head);
    expect(repo.index()).toBe(index);
    expect(repo.readState()).toMatchObject({ area: 'backend' });
  });

  it('refuses to create an empty commit', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', 'unstaged\n');
    const head = repo.head();

    const result = await run(['commit'], { cwd: repo.dir, ui: scriptedUi() });

    expect(result.code).toBe(1);
    expect(result.output).toContain('Nothing to commit: there are no staged changes.');
    expect(repo.head()).toBe(head);
  });

  it('does not include unstaged changes', async () => {
    const repo = await stagedBackend();
    repo.write('frontend/app.js', 'unstaged change\n');
    repo.write('backend/auth.js', 'unstaged change in the same area\n');

    await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({ selectCommitType: 'fix', inputDescription: 'x' }),
    });

    expect(repo.git(['show', '--name-only', '--format=', 'HEAD'])).toBe('backend/server.js');
    expect(repo.git(['status', '--porcelain'])).toBe(' M backend/auth.js\n M frontend/app.js');
  });

  it('keeps staged changes and the selection when a pre-commit hook fails', async () => {
    const repo = await stagedBackend();
    installHook(repo, 'pre-commit', 'echo "lint failed" >&2\nexit 1');
    const head = repo.head();
    const index = repo.index();

    const result = await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({ selectCommitType: 'fix', inputDescription: 'x' }),
    });

    expect(result.code).toBe(1);
    expect(result.output).toContain('Git did not create the commit');
    expect(result.gitOutput).toContain('lint failed');
    expect(repo.head()).toBe(head);
    expect(repo.index()).toBe(index);
    expect(repo.readState()).toMatchObject({ area: 'backend' });
  });

  it('runs existing hooks (pre-commit and commit-msg) instead of bypassing them', async () => {
    const repo = await stagedBackend();
    installHook(repo, 'pre-commit', 'touch "$(git rev-parse --git-dir)/pre-commit-ran"');
    installHook(
      repo,
      'commit-msg',
      `grep -Eq '^[a-z]+(\\([a-z-]+\\))?!?: .+' "$1" || { echo "bad message" >&2; exit 1; }\ncp "$1" "$(git rev-parse --git-dir)/seen-message"`,
    );

    const result = await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({ selectCommitType: 'perf', inputDescription: 'cache sessions' }),
    });

    expect(result.code).toBe(0);
    expect(repo.exists('.git/pre-commit-ran')).toBe(true);
    expect(repo.read('.git/seen-message').trim()).toBe('perf(backend): cache sessions');
  });

  it('clears the selection after a successful commit', async () => {
    const repo = await stagedBackend();
    expect(repo.readState()).not.toBeNull();

    await run(['commit'], {
      cwd: repo.dir,
      ui: commitUi({ selectCommitType: 'fix', inputDescription: 'x' }),
    });

    expect(repo.readState()).toBeNull();
  });

  it('stops before any question when no commit identity is configured', async () => {
    const repo = await stagedBackend();
    const emptyGlobal = path.join(tempDir('gw-cfg-'), 'gitconfig');
    writeFileSync(emptyGlobal, '');
    repo.git(['config', 'user.useConfigOnly', 'true']);
    const ui = scriptedUi();

    const result = await run(['commit'], {
      cwd: repo.dir,
      ui,
      env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGlobal },
    });

    expect(result.code).toBe(1);
    expect(result.output).toContain('Git has no usable commit identity');
    expect(result.output).toContain('never changes Git configuration');
    expect(ui.calls).toEqual([]);
    // Nothing was configured on the user's behalf.
    expect(() => repo.git(['config', '--local', '--get', 'user.name'])).toThrow();
  });

  describe('signed commits (commit.gpgsign)', () => {
    function fakeGpg(succeed) {
      const script = path.join(tempDir('gw-gpg-'), 'fake-gpg');
      writeFileSync(
        script,
        succeed
          ? `#!/bin/sh\ncat >/dev/null\nprintf '\\n[GNUPG:] SIG_CREATED D 1 8 00 1700000000 FAKE\\n' >&2\nprintf '%s\\n' '-----BEGIN PGP SIGNATURE-----' '' 'ZmFrZQ==' '-----END PGP SIGNATURE-----'\n`
          : '#!/bin/sh\ncat >/dev/null\necho "gpg: signing failed: No secret key" >&2\nexit 2\n',
      );
      chmodSync(script, 0o755);
      return script;
    }

    it('signs through Git and shows the signing mode in the preview', async () => {
      const repo = await stagedBackend();
      repo.git(['config', 'commit.gpgsign', 'true']);
      repo.git(['config', 'gpg.program', fakeGpg(true)]);
      const ui = commitUi({ selectCommitType: 'fix', inputDescription: 'signed change' });

      const result = await run(['commit'], { cwd: repo.dir, ui });

      expect(result.code).toBe(0);
      expect(ui.called('showCommitPreview')[0].options.signing).toBe('openpgp');
      expect(repo.git(['cat-file', 'commit', 'HEAD'])).toContain(
        'gpgsig -----BEGIN PGP SIGNATURE-----',
      );
    });

    it('keeps the index and explains a signing failure', async () => {
      const repo = await stagedBackend();
      repo.git(['config', 'commit.gpgsign', 'true']);
      repo.git(['config', 'gpg.program', fakeGpg(false)]);
      const head = repo.head();
      const index = repo.index();

      const result = await run(['commit'], {
        cwd: repo.dir,
        ui: commitUi({ selectCommitType: 'fix', inputDescription: 'x' }),
      });

      expect(result.code).not.toBe(0);
      expect(result.output).toContain('Signing failed');
      expect(repo.head()).toBe(head);
      expect(repo.index()).toBe(index);
    });
  });

  it('refuses to commit with unresolved conflicts', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '-c', 'other']);
    repo.write('docs/guide.md', 'other\n');
    repo.git(['commit', '-qam', 'other']);
    repo.git(['switch', '-q', 'main']);
    repo.write('docs/guide.md', 'main\n');
    repo.git(['commit', '-qam', 'main']);
    expect(() => repo.git(['merge', 'other'])).toThrow();

    const result = await run(['commit'], { cwd: repo.dir, ui: scriptedUi() });

    expect(result.code).toBe(1);
    expect(result.output).toContain('unresolved merge conflicts');
  });

  it('hands a merge commit to native Git so the prepared message is used', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '-c', 'other']);
    repo.write('docs/guide.md', 'other\n');
    repo.git(['commit', '-qam', 'other']);
    repo.git(['switch', '-q', 'main']);
    repo.write('frontend/app.js', 'main\n');
    repo.git(['commit', '-qam', 'main']);
    repo.git(['merge', '--no-commit', '--no-ff', 'other']);

    const result = await run(['commit'], { cwd: repo.dir, ui: scriptedUi() });

    expect(result.code).toBe(0);
    expect(repo.lastMessage()).toMatch(/^Merge branch 'other'/);
    expect(repo.git(['rev-list', '--parents', '-1', 'HEAD']).split(' ')).toHaveLength(3);
  });

  it('allows a commit on a detached HEAD but warns about it', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '--detach']);
    repo.write('backend/auth.js', '2\n');
    repo.git(['add', 'backend']);

    const result = await run(['commit', '--type', 'fix', '--message', 'x', '--yes'], {
      cwd: repo.dir,
    });

    expect(result.code).toBe(0);
    expect(result.output).toContain('HEAD is detached');
  });
});

describe('git commit — index changes during the questions', () => {
  it('refuses to commit when the index changed after the analysis', async () => {
    const repo = await stagedBackend();
    const head = repo.head();
    const ui = commitUi({
      selectCommitType: 'fix',
      inputDescription: () => {
        // Simulates another terminal or an IDE staging something meanwhile.
        repo.write('frontend/app.js', 'sneaked in\n');
        repo.git(['add', 'frontend/app.js']);
        return 'x';
      },
    });

    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code).toBe(1);
    expect(result.output).toContain(
      'The staged changes were modified while the commit was being prepared',
    );
    expect(repo.head()).toBe(head);
    expect(repo.staged()).toEqual(['M\tbackend/server.js', 'M\tfrontend/app.js']);
  });
});
