import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupTemp,
  createRemote,
  createRepo,
  run,
  scriptedUi,
  tempDir,
} from '../helpers/repo.js';
import { RepositoryRegistry } from '../../src/config/repositories.js';

afterEach(cleanupTemp);

describe('git-workflow init', () => {
  it('proposes areas from workspaces and writes only after confirmation', async () => {
    const repo = createRepo({
      config: null,
      files: {
        'package.json': JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }),
        'package-lock.json': '{}',
        'apps/web/index.js': '1',
        'apps/api/index.js': '1',
        'packages/shared/index.js': '1',
        'docs/a.md': '1',
      },
    });

    const declined = await run(['init'], {
      cwd: repo.dir,
      ui: scriptedUi({ confirmWriteConfig: false }),
    });
    expect(declined.code).toBe(3);
    expect(new RepositoryRegistry({ env: process.env }).files()).toEqual([]);

    const ui = scriptedUi({ confirmWriteConfig: true });
    const accepted = await run(['init'], { cwd: repo.dir, ui });
    expect(accepted.code).toBe(0);
    const [file] = new RepositoryRegistry({ env: process.env }).files().filter((f) => f.includes('my-repo-'));
    expect(file.startsWith(path.join(process.env.HOME, '.git-workflow', 'config', 'repositories'))).toBe(true);
    const get = (key) => repo.git(['config', '--file', file, '--get-all', key]);
    expect(repo.git(['config', '--file', file, '--name-only', '--get-regexp', '^area\\..*\\.scope$']).split('\n'))
      .toEqual(['area.api.scope', 'area.web.scope', 'area.shared.scope', 'area.docs.scope', 'area.package.scope']);
    expect(get('area.api.path')).toBe('apps/api/');
    expect(get('repository.match')).toBe(`path:${repo.dir}`);
    expect(readFileSync(file, 'utf8')).toBe(ui.called('showConfigProposal')[0].options.text);
    // The repository itself is untouched: no new, ignored or modified files.
    expect(repo.git(['status', '--porcelain', '--ignored'])).toBe('');

    const shown = await run(['config'], { cwd: repo.dir });
    expect(shown.output).toContain('Configuration is valid: ~/.git-workflow/config/repositories/');
    expect(shown.output).toMatch(/api +scope: api +paths: apps\/api\//);
  });

  it('records the origin remote so other clones of it use the same configuration', async () => {
    const repo = createRepo({ config: null });
    repo.git(['remote', 'add', 'origin', 'git@github.com:Acme/Shop.git']);
    await run(['init', '--yes'], { cwd: repo.dir });
    const [file] = new RepositoryRegistry({ env: process.env }).files().filter((f) => f.includes('my-repo-'));
    expect(repo.git(['config', '--file', file, '--get-all', 'repository.match']).split('\n')).toEqual([
      `path:${repo.dir}`,
      'remote:github.com/acme/shop',
    ]);
  });

  it('never overwrites an existing configuration', async () => {
    const repo = createRepo();
    const before = readFileSync(repo.configFile(), 'utf8');

    const result = await run(['init', '--yes'], { cwd: repo.dir });

    expect(result.code).toBe(1);
    expect(result.output).toContain('already configured by');
    expect(result.output).toContain('it was left unchanged');
    expect(readFileSync(repo.configFile(), 'utf8')).toBe(before);
  });

  it('requires --yes without a terminal', async () => {
    const repo = createRepo({ config: null });
    const result = await run(['init'], { cwd: repo.dir, ui: null });
    expect(result.code).toBe(2);
    expect(new RepositoryRegistry({ env: process.env }).files().filter((f) => f.includes('my-repo-'))).toEqual([]);
  });
});

describe('git-workflow config', () => {
  it('validates and displays the active configuration', async () => {
    const repo = createRepo();
    const result = await run(['config'], { cwd: repo.dir });
    expect(result.code).toBe(0);
    expect(result.output).toContain('Configuration is valid');
    expect(result.output).toMatch(
      /package +scope: package +paths: package\.json, package-lock\.json/,
    );
  });

  it('prints JSON with --json, and lists every problem for invalid files', async () => {
    const repo = createRepo();
    const json = await run(['config', '--json'], { cwd: repo.dir });
    expect(JSON.parse(json.output).areas.map((a) => a.name)).toEqual([
      'frontend',
      'backend',
      'package',
      'docs',
    ]);

    repo.writeConfigText(
      `[repository]\n\tmatch = "path:${repo.dir}"\n[area "x"]\n\tpath = ../up\n\tcolour = red\n[push]\n\tconfirm = maybe\n`,
    );
    const invalid = await run(['config'], { cwd: repo.dir });
    expect(invalid.code).toBe(2);
    expect(invalid.output).toContain('area.x.colour: unknown setting');

    repo.writeConfigText(
      `[repository]\n\tmatch = "path:${repo.dir}"\n[area "x"]\n\tpath = ../up\n[push]\n\tconfirm = maybe\n`,
    );
    const invalidValues = await run(['config'], { cwd: repo.dir });
    expect(invalidValues.code).toBe(2);
    expect(invalidValues.output).toContain('areas.x.paths[0]');
    expect(invalidValues.output).toContain('push.confirm');
  });

  it('reports detected defaults when there is no file', async () => {
    const repo = createRepo({ config: null });
    const result = await run(['config'], { cwd: repo.dir });
    expect(result.output).toContain('No repository configuration matches this repository');
    expect(result.output).toContain('git-workflow init');
    expect(result.output).toContain('Project areas (detected from the layout)');
  });
});

describe('git-workflow status', () => {
  it('shows repository, branch, upstream and staged/unstaged/untracked counts per area', async () => {
    const repo = createRepo();
    const remote = createRemote();
    repo.git(['remote', 'add', 'origin', remote]);
    repo.git(['push', '-q', '-u', 'origin', 'main']);
    repo.write('backend/server.js', 'staged\n');
    repo.git(['add', 'backend/server.js']);
    repo.write('frontend/app.js', 'unstaged\n');
    repo.write('docs/new.md', 'untracked\n');
    repo.write('notes.txt', 'outside\n');
    const index = repo.index();

    const result = await run(['status'], { cwd: repo.dir });

    expect(result.code).toBe(0);
    expect(result.output).toContain('Repository: my repo ñ');
    expect(result.output).toContain('Branch:     main');
    expect(result.output).toContain('Upstream:   origin/main (up to date');
    expect(result.output).toMatch(/frontend +0 +1 +0/);
    expect(result.output).toMatch(/backend +1 +0 +0/);
    expect(result.output).toMatch(/docs +0 +0 +1/);
    expect(result.output).toMatch(/\(outside areas\) +0 +0 +1/);
    expect(result.output).toMatch(/total +1 +1 +2/);
    expect(repo.index()).toBe(index);
  });
});

describe('git-workflow doctor', () => {
  it('checks Node.js, Git, configuration, hooks, signing and identity', async () => {
    const repo = createRepo();
    repo.write('.git/hooks/pre-commit', '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(repo.dir, '.git/hooks/pre-commit'), 0o755);
    repo.write('.git/hooks/commit-msg', '#!/bin/sh\nexit 0\n'); // not executable
    repo.git(['config', 'alias.add', 'add -v']);

    const result = await run(['doctor'], { cwd: repo.dir });

    expect(result.output).toMatch(/✔ Node\.js/);
    expect(result.output).toMatch(/✔ Git executable +\/.*git/);
    expect(result.output).toMatch(/✔ Configuration +~\/\.git-workflow\/config\/repositories\/.*\(path:.*\): 4 area/);
    expect(result.output).toMatch(/✔ Mode +configured/);
    expect(result.output).toMatch(/✔ Git hooks +core\.hooksPath unset; git-workflow installs no hooks/);
    expect(result.output).toMatch(/✔ Git hooks +pre-commit in .* run normally/);
    expect(result.output).toMatch(/⚠ Git hooks +not executable, so Git ignores them: commit-msg/);
    expect(result.output).toMatch(/⚠ Git alias +alias\.add is set but Git ignores/);
    expect(result.output).toMatch(/✔ Commit identity/);
    expect(result.code).toBe(0);
  });

  it('fails on a git wrapper that would recurse and on a missing signing program', async () => {
    const repo = createRepo();
    const bin = tempDir('gw-wrapper-');
    writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexec git-workflow "$@"\n');
    chmodSync(path.join(bin, 'git'), 0o755);
    repo.git(['config', 'commit.gpgsign', 'true']);
    repo.git(['config', 'gpg.program', '/nonexistent/gpg']);

    const result = await run(['doctor'], {
      cwd: repo.dir,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/✖ Git executable .*would recurse/s);
  });

  it('reports conflicts in startup files and works outside a repository', async () => {
    const home = tempDir('gw-home-');
    writeFileSync(path.join(home, '.zshrc'), 'alias git=hub\n');
    const result = await run(['doctor'], { cwd: tempDir(), env: { ...process.env, HOME: home } });
    expect(result.output).toMatch(/✖ Command conflict +~\/\.zshrc defines "alias git=\.\.\."/);
    expect(result.output).toMatch(/⚠ Repository +Not a Git repository/);
    expect(existsSync(path.join(home, '.zshrc'))).toBe(true);
    expect(readFileSync(path.join(home, '.zshrc'), 'utf8')).toBe('alias git=hub\n');
  });
});

describe('recursion guard', () => {
  it('refuses to run add/commit/push when started from a Git process it launched', async () => {
    const repo = createRepo();
    repo.write('backend/server.js', 'x\n');
    const index = repo.index();

    const result = await run(['add', '.', '--area', 'backend', '--yes'], {
      cwd: repo.dir,
      env: { ...process.env, GIT_WORKFLOW_ACTIVE: '1' },
    });

    expect(result.code).toBe(2);
    expect(result.output).toContain('Recursive invocation refused');
    expect(repo.index()).toBe(index);
  });

  it('marks the Git processes it starts so hooks can see it', async () => {
    const repo = createRepo();
    repo.write(
      '.git/hooks/pre-commit',
      '#!/bin/sh\necho "$GIT_WORKFLOW_ACTIVE" > "$(git rev-parse --git-dir)/marker"\n',
    );
    chmodSync(path.join(repo.dir, '.git/hooks/pre-commit'), 0o755);
    repo.write('backend/server.js', 'x\n');
    repo.git(['add', 'backend']);

    await run(['commit', '--type', 'fix', '--message', 'x', '--yes'], { cwd: repo.dir });

    expect(repo.read('.git/marker').trim()).toBe('1');
  });
});
