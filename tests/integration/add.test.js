import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { cleanupTemp, createRepo, run, scriptedUi } from '../helpers/repo.js';

afterEach(cleanupTemp);

/** Modify one file in every default area plus an unrelated root file. */
function touchEverything(repo) {
  repo.write('frontend/app.js', 'export const app = 2;\n');
  repo.write('backend/server.js', 'export const server = 2;\n');
  repo.write('docs/guide.md', '# Guide v2\n');
  repo.write('package.json', '{ "name": "demo", "version": "2.0.0" }\n');
  repo.write('package-lock.json', '{ "lockfileVersion": 3 }\n');
  repo.write('README.md', '# Demo v2\n');
}

const stageArea = (area, extra = {}) =>
  scriptedUi({ selectArea: area, confirmStaging: true, ...extra });

describe('git add . — area selection', () => {
  it.each([
    ['frontend', ['M\tfrontend/app.js']],
    ['backend', ['M\tbackend/server.js']],
    ['package', ['M\tpackage-lock.json', 'M\tpackage.json']],
    ['docs', ['M\tdocs/guide.md']],
  ])('stages only the %s area', async (area, expected) => {
    const repo = createRepo();
    touchEverything(repo);

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea(area) });

    expect(result.code).toBe(0);
    expect(repo.staged()).toEqual(expected);
    expect(result.output).toContain(`Successfully staged ${area} changes.`);
    expect(result.output).toContain(`Selected scope: ${area}`);
    expect(repo.readState()).toMatchObject({ area, scope: area, branch: 'main' });
  });

  it('offers every configured area plus "all" with change counts', async () => {
    const repo = createRepo();
    touchEverything(repo);
    const ui = stageArea('backend');

    await run(['add', '.'], { cwd: repo.dir, ui });

    const [{ options }] = ui.called('selectArea');
    expect(options.areaCounts.map((s) => [s.area.name, s.count])).toEqual([
      ['frontend', 1],
      ['backend', 1],
      ['package', 2],
      ['docs', 1],
    ]);
    expect(options.totalCount).toBe(6);
  });

  it('stages everything for "all" and leaves the scope to the commit', async () => {
    const repo = createRepo();
    touchEverything(repo);
    repo.write('new-root-file.txt', 'x\n');

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('all') });

    expect(result.code).toBe(0);
    expect(repo.staged()).toHaveLength(7);
    expect(repo.readState()).toMatchObject({ area: 'all', scope: null });
  });

  it('does not stage nested files that only share a name with an area path', async () => {
    const repo = createRepo();
    repo.write('frontend/package.json', '{ "name": "frontend" }\n');
    repo.write('package.json', '{ "name": "demo", "private": true }\n');

    await run(['add', '.'], { cwd: repo.dir, ui: stageArea('package') });

    expect(repo.staged()).toEqual(['M\tpackage.json']);
  });
});

describe('git add . — configuration', () => {
  it('supports custom areas whose scope differs from the directory name', async () => {
    const repo = createRepo({
      config: {
        areas: {
          api: { paths: ['services/api/'], scope: 'api-server' },
          web: { paths: ['apps/web/'] },
        },
      },
      files: { 'services/api/index.js': '1\n', 'apps/web/index.js': '1\n' },
    });
    repo.write('services/api/index.js', '2\n');
    repo.write('apps/web/index.js', '2\n');

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('api') });

    expect(result.code).toBe(0);
    expect(repo.staged()).toEqual(['M\tservices/api/index.js']);
    expect(result.output).toContain('Selected scope: api-server');
    expect(repo.readState()).toMatchObject({ area: 'api', scope: 'api-server' });
  });

  it('supports several paths (directories, files and globs) per area', async () => {
    const repo = createRepo({
      config: {
        areas: {
          tooling: {
            paths: ['scripts/', '.github/', 'Makefile', 'config/*.json'],
            scope: 'tooling',
          },
        },
      },
      files: {
        'scripts/a.sh': '1\n',
        '.github/ci.yml': '1\n',
        Makefile: '1\n',
        'config/a.json': '1\n',
        'config/b.yml': '1\n',
        'src/x.js': '1\n',
      },
    });
    for (const file of [
      'scripts/a.sh',
      '.github/ci.yml',
      'Makefile',
      'config/a.json',
      'config/b.yml',
      'src/x.js',
    ])
      repo.write(file, '2\n');

    await run(['add', '.'], { cwd: repo.dir, ui: stageArea('tooling') });

    expect(repo.staged()).toEqual([
      'M\t.github/ci.yml',
      'M\tMakefile',
      'M\tconfig/a.json',
      'M\tscripts/a.sh',
    ]);
  });

  it('rejects an unknown --area with exit code 2 and changes nothing', async () => {
    const repo = createRepo();
    touchEverything(repo);
    const before = repo.index();

    const result = await run(['add', '.', '--area', 'mobile', '--yes'], { cwd: repo.dir });

    expect(result.code).toBe(2);
    expect(result.output).toContain('Unknown project area "mobile"');
    expect(repo.index()).toBe(before);
  });

  it('reports an invalid configuration with actionable messages', async () => {
    const repo = createRepo({
      config: {
        areas: { all: { paths: ['x/'] }, web: { paths: ['/abs'] } },
        push: { confirm: 'maybe' },
      },
    });
    repo.write('frontend/app.js', 'changed\n');

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('web') });

    expect(result.code).toBe(2);
    expect(result.output).toMatch(/Invalid ~\/\.git-workflow\/config\/repositories\/.*\.conf \(3 problems\)/);
    expect(result.output).toContain('areas.all: "all" is reserved');
    expect(result.output).toContain('areas.web.paths[0]: must be relative to the repository root');
    expect(result.output).toContain('push.confirm: must be true or false');
    expect(repo.staged()).toEqual([]);
  });

  it('reports a configuration file with a syntax error and its line', async () => {
    const repo = createRepo({ config: null });
    repo.write('frontend/app.js', 'changed\n');
    repo.writeConfigText(`[repository]\n\tmatch = "path:${repo.dir}"\n[area "web\n`);

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('frontend') });

    expect(result.code).toBe(2);
    expect(result.output).toMatch(/Could not read .*\.conf/);
    expect(result.output).toMatch(/bad config line 3/);
    expect(repo.staged()).toEqual([]);
  });

  it('does not run in an unregistered repository by default', async () => {
    const repo = createRepo({ config: null });
    repo.write('backend/server.js', 'changed\n');

    const result = await run(['add', '.'], { cwd: repo.dir, ui: scriptedUi() });

    expect(result.code).toBe(2);
    expect(result.output).toContain('This repository is not registered');
    expect(result.output).toContain('git-workflow repo register');
    expect(repo.staged()).toEqual([]);
  });

  it('with mode = on, detects areas from the layout when no configuration exists', async () => {
    const repo = createRepo({ config: null });
    repo.write('backend/server.js', 'changed\n');
    const ui = stageArea('backend');

    const result = await run(['add', '.'], {
      cwd: repo.dir,
      ui,
      env: { ...process.env, GIT_WORKFLOW_MODE: 'on' },
    });

    expect(result.code).toBe(0);
    expect(result.output).toContain('No project areas are configured for this repository');
    expect(ui.called('selectArea')[0].options.areaCounts.map((s) => s.area.name)).toEqual([
      'backend',
      'docs',
      'frontend',
      'package',
    ]);
    expect(repo.staged()).toEqual(['M\tbackend/server.js']);
  });

  it('works from a nested directory and pre-selects the area you are in', async () => {
    const repo = createRepo();
    touchEverything(repo);
    repo.write('backend/src/deep/file.js', '1\n');
    const ui = stageArea('backend');

    const result = await run(['add', '.'], { cwd: path.join(repo.dir, 'backend/src/deep'), ui });

    expect(result.code).toBe(0);
    expect(ui.called('selectArea')[0].options.defaultValue).toBe('backend');
    expect(repo.staged()).toEqual(['A\tbackend/src/deep/file.js', 'M\tbackend/server.js']);
  });
});

describe('git add . — kinds of changes', () => {
  it('stages untracked, modified, deleted and renamed files', async () => {
    const repo = createRepo();
    repo.write('frontend/new.js', 'new\n');
    repo.write('frontend/app.js', 'modified\n');
    repo.remove('frontend/styles.css');
    repo.rename('backend/auth.js', 'frontend/auth.js'); // rename across areas: only the frontend half is staged
    repo.write('frontend/old-name.js', 'rename me\n');
    repo.git(['add', 'frontend/old-name.js']);
    repo.git(['commit', '-q', '-m', 'add file']);
    repo.rename('frontend/old-name.js', 'frontend/new-name.js');

    const ui = stageArea('frontend');
    const result = await run(['add', '.'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(repo.staged()).toEqual([
      'A\tfrontend/auth.js',
      'A\tfrontend/new.js',
      'D\tfrontend/styles.css',
      'M\tfrontend/app.js',
      'R\tfrontend/old-name.js -> frontend/new-name.js',
    ]);
    // The other half of the cross-area move stays unstaged.
    expect(repo.git(['status', '--porcelain', '--', 'backend/'])).toBe(' D backend/auth.js');
    const preview = ui.called('showStagingPreview')[0].options;
    expect(preview.files.map((f) => f.change).sort()).toEqual([
      'deleted',
      'deleted',
      'modified',
      'new',
      'new',
      'new',
    ]);
  });

  it('handles file names with spaces, quotes, globs, colons, newlines and unicode', async () => {
    const repo = createRepo();
    const names = [
      'frontend/my file (1).js',
      'frontend/weird*name[1]?.js',
      "frontend/quote\"s and 'apostrophes'.js",
      'frontend/:leading-colon.js',
      'frontend/new\nline.js',
      'frontend/ünïcödé ファイル.js',
      'frontend/-dash.js',
      'frontend/$(touch pwned).js',
    ];
    for (const name of names) repo.write(name, 'x\n');
    repo.write('frontend/weird-not-matched.js', 'must also be staged as its own file\n');
    repo.write('backend/my file (1).js', 'unrelated\n');

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('frontend') });

    expect(result.code).toBe(0);
    const staged = repo
      .git(['diff', '--cached', '--name-only', '-z'])
      .split('\0')
      .filter(Boolean)
      .sort();
    expect(staged).toEqual([...names, 'frontend/weird-not-matched.js'].sort());
    expect(repo.exists('pwned')).toBe(false);
    expect(repo.git(['status', '--porcelain', '-z', '--', 'backend/'])).toContain(
      'backend/my file (1).js',
    );
  });

  it('never stages ignored files', async () => {
    const repo = createRepo();
    repo.write('.gitignore', '*.log\n');
    repo.git(['add', '.gitignore']);
    repo.git(['commit', '-q', '-m', 'ignore logs']);
    repo.write('frontend/debug.log', 'noise\n');
    repo.write('frontend/app.js', 'changed\n');

    await run(['add', '.'], { cwd: repo.dir, ui: stageArea('frontend') });

    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
  });
});

describe('git add . — preserving existing work', () => {
  it('keeps previously staged changes (including partial staging) in other areas', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', 'staged version\n');
    repo.git(['add', 'backend/server.js']);
    repo.write('backend/server.js', 'newer unstaged version\n'); // index differs from worktree
    const backendIndexBefore = repo.git(['ls-files', '--stage', 'backend/server.js']);
    repo.write('frontend/app.js', 'changed\n');

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('frontend') });

    expect(result.code).toBe(0);
    expect(repo.git(['ls-files', '--stage', 'backend/server.js'])).toBe(backendIndexBefore);
    expect(repo.read('backend/server.js')).toBe('newer unstaged version\n');
    expect(repo.staged()).toEqual(['M\tbackend/server.js', 'M\tfrontend/app.js']);
    expect(result.output).toContain(
      '1 previously staged file(s) outside "frontend" are still staged',
    );
  });

  it('leaves unrelated untracked and modified files alone', async () => {
    const repo = createRepo();
    touchEverything(repo);
    repo.write('backend/untracked.js', 'x\n');
    repo.write('scratch.txt', 'x\n');

    await run(['add', '.'], { cwd: repo.dir, ui: stageArea('docs') });

    expect(repo.staged()).toEqual(['M\tdocs/guide.md']);
    const status = repo.git(['status', '--porcelain', '--untracked-files=all']);
    expect(status).toContain('?? backend/untracked.js');
    expect(status).toContain('?? scratch.txt');
    expect(status).toContain(' M backend/server.js');
    expect(repo.read('backend/server.js')).toBe('export const server = 2;\n');
  });

  it.each([
    ['selecting "cancel"', { selectArea: 'cancel' }],
    ['declining the confirmation', { selectArea: 'frontend', confirmStaging: false }],
  ])('changes nothing when %s', async (_label, answers) => {
    const repo = createRepo();
    touchEverything(repo);
    repo.git(['add', 'README.md']);
    const before = repo.index();

    const result = await run(['add', '.'], { cwd: repo.dir, ui: scriptedUi(answers) });

    expect(result.code).toBe(3);
    expect(result.output).toContain('Cancelled. Nothing was staged.');
    expect(repo.index()).toBe(before);
    expect(repo.readState()).toBeNull();
  });

  it('treats Ctrl+C in a prompt as cancellation (exit 130) without changes', async () => {
    const repo = createRepo();
    touchEverything(repo);
    const before = repo.index();
    const ctrlC = () => {
      const error = new Error('User force closed the prompt with SIGINT');
      error.name = 'ExitPromptError';
      throw error;
    };

    const result = await run(['add', '.'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectArea: ctrlC }),
    });

    expect(result.code).toBe(130);
    expect(repo.index()).toBe(before);
  });

  it('shows a preview with the file count before asking', async () => {
    const repo = createRepo();
    repo.write('frontend/a.js', '1\n');
    repo.write('frontend/b.js', '1\n');
    const ui = stageArea('frontend', {
      confirmStaging: (options) => {
        expect(options).toEqual({ label: 'frontend', count: 2 });
        // Nothing staged yet at confirmation time.
        expect(repo.staged()).toEqual([]);
        return true;
      },
    });

    await run(['add', '.'], { cwd: repo.dir, ui });

    const order = ui.calls.map((call) => call.name);
    expect(order).toEqual([
      'showChangeSummary',
      'selectArea',
      'showStagingPreview',
      'confirmStaging',
    ]);
    expect(ui.called('showStagingPreview')[0].options.files).toHaveLength(2);
  });
});

describe('git add . — edge cases', () => {
  it('does nothing on a clean working tree', async () => {
    const repo = createRepo();
    const ui = scriptedUi();

    const result = await run(['add', '.'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(result.output).toContain('Nothing to stage');
    expect(ui.calls).toEqual([]);
  });

  it('says so when the selected area has no changes', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', 'changed\n');

    const result = await run(['add', '.'], {
      cwd: repo.dir,
      ui: scriptedUi({ selectArea: 'docs' }),
    });

    expect(result.code).toBe(0);
    expect(result.output).toContain('No changes in docs. Nothing was staged.');
    expect(repo.staged()).toEqual([]);
  });

  it('works before the first commit', async () => {
    const repo = createRepo({ commit: false });

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('backend') });

    expect(result.code).toBe(0);
    expect(repo.staged()).toEqual(['A\tbackend/auth.js', 'A\tbackend/server.js']);
    expect(repo.readState()).toMatchObject({ area: 'backend', head: null });
  });

  it('refuses to stage files that still contain conflict markers', async () => {
    const repo = createRepo();
    repo.git(['switch', '-q', '-c', 'other']);
    repo.write('frontend/app.js', 'other side\n');
    repo.git(['commit', '-qam', 'other']);
    repo.git(['switch', '-q', 'main']);
    repo.write('frontend/app.js', 'main side\n');
    repo.git(['commit', '-qam', 'main']);
    expect(() => repo.git(['merge', 'other'])).toThrow();
    const before = repo.index();

    const blocked = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('frontend') });
    expect(blocked.code).toBe(1);
    expect(blocked.output).toContain('still contain merge conflict markers');
    expect(repo.index()).toBe(before);

    repo.write('frontend/app.js', 'resolved\n');
    const resolved = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('frontend') });
    expect(resolved.code).toBe(0);
    expect(repo.git(['diff', '--name-only', '--diff-filter=U'])).toBe('');
  });

  it('fails with exit code 128 outside a repository', async () => {
    const { tempDir } = await import('../helpers/repo.js');
    const result = await run(['add', '.'], { cwd: tempDir() });
    expect(result.code).toBe(128);
    expect(result.output).toContain('Not a Git repository');
  });

  it('fails clearly when Git is not installed', async () => {
    const repo = createRepo();
    const result = await run(['add', '.'], {
      cwd: repo.dir,
      env: { ...process.env, GIT_WORKFLOW_GIT_BINARY: '/nonexistent/git' },
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain('Git executable "/nonexistent/git" was not found');
  });
});

describe('git add . — summary, partial staging and nested repositories', () => {
  it('summarises modified, untracked, deleted, renamed and already staged files before the menu', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'modified\n');
    repo.write('frontend/new.js', 'new\n');
    repo.remove('backend/auth.js');
    repo.git(['mv', 'docs/guide.md', 'docs/manual.md']);
    repo.write('README.md', 'staged\n');
    repo.git(['add', 'README.md']);
    const ui = stageArea('frontend');

    await run(['add', '.'], { cwd: repo.dir, ui });

    const summary = ui.called('showChangeSummary')[0].options;
    expect(summary.totals).toMatchObject({
      modified: 1,
      untracked: 1,
      deleted: 1,
      renamed: 1,
      staged: 2,
    });
    expect(summary.areaCounts.map((item) => [item.area.name, item.count])).toEqual([
      ['frontend', 2],
      ['backend', 1],
      ['package', 0],
      ['docs', 0],
    ]);
    expect(summary.stagedFiles.sort()).toEqual(['README.md', 'docs/manual.md']);
  });

  it('never overwrites the staged part of a partially staged file by default', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'staged version\n');
    repo.git(['add', 'frontend/app.js']);
    repo.write('frontend/app.js', 'staged version\nplus unstaged work\n');
    repo.write('frontend/other.js', 'new\n');
    const indexBefore = repo.git(['ls-files', '--stage', 'frontend/app.js']);
    const ui = stageArea('frontend', { choosePartialHandling: false });

    const result = await run(['add', '.'], { cwd: repo.dir, ui });

    expect(result.code).toBe(0);
    expect(repo.git(['ls-files', '--stage', 'frontend/app.js'])).toBe(indexBefore);
    expect(repo.staged()).toEqual(['A\tfrontend/other.js', 'M\tfrontend/app.js']);
    expect(ui.called('showStagingPreview')[0].options.partial.map((f) => f.path)).toEqual([
      'frontend/app.js',
    ]);
    expect(ui.called('confirmStaging')[0].options.count).toBe(1);
  });

  it('stages the rest of a partially staged file only when asked to', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'v1\n');
    repo.git(['add', 'frontend/app.js']);
    repo.write('frontend/app.js', 'v2\n');

    await run(['add', '.'], {
      cwd: repo.dir,
      ui: stageArea('frontend', { choosePartialHandling: true }),
    });

    expect(repo.git(['diff', '--name-only'])).toBe('');
    expect(repo.git(['show', ':frontend/app.js'])).toBe('v2');
  });

  it('leaves partially staged files alone with --yes unless --include-partial is given', async () => {
    const repo = createRepo();
    repo.write('frontend/app.js', 'v1\n');
    repo.git(['add', 'frontend/app.js']);
    repo.write('frontend/app.js', 'v2\n');

    await run(['add', '.', '--area', 'frontend', '--yes'], { cwd: repo.dir });
    expect(repo.git(['show', ':frontend/app.js'])).toBe('v1');

    await run(['add', '.', '--area', 'frontend', '--yes', '--include-partial'], { cwd: repo.dir });
    expect(repo.git(['show', ':frontend/app.js'])).toBe('v2');
  });

  it('never stages an untracked nested repository (no accidental gitlink)', async () => {
    const repo = createRepo();
    repo.write('frontend/vendor-lib/index.js', 'x\n');
    repo.git(['init', '-q', 'frontend/vendor-lib']);
    repo.write('frontend/app.js', 'changed\n');

    const result = await run(['add', '.'], { cwd: repo.dir, ui: stageArea('frontend') });

    expect(result.code).toBe(0);
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
    expect(result.output).toContain('Skipping nested repository frontend/vendor-lib/');
  });

  it('handles unicode and leading special characters, and repositories whose path contains spaces', async () => {
    const repo = createRepo();
    const names = [
      'backend/#hash.js',
      'backend/!bang.js',
      'backend/.hidden',
      'backend/ñandú/文件 名.js',
      'backend/ deep/ space .js',
    ];
    for (const name of names) repo.write(name, 'x\n');

    await run(['add', '.'], { cwd: repo.dir, ui: stageArea('backend') });

    const staged = repo
      .git(['diff', '--cached', '--name-only', '-z'])
      .split('\0')
      .filter(Boolean)
      .sort();
    expect(staged).toEqual([...names].sort());
  });
});
