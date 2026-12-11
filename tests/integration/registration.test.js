import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemp, git, run, scriptedUi, tempDir } from '../helpers/repo.js';
import { WorkflowHome } from '../../src/config/home.js';

afterEach(cleanupTemp);

const FILES = { 'web/a.js': '1\n', 'api/b.js': '1\n', 'docs/c.md': '1\n', 'package.json': '{}\n' };

/** A committed repository at <new temp dir>/<name>. */
function makeRepo(name = 'app', files = FILES) {
  const dir = path.join(tempDir('gw-reg-'), name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'chore: initial commit']);
  return dir;
}

/** Path + content hash of every file in a directory (including .git). */
function snapshot(dir) {
  const files = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[path.relative(dir, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return files;
}

const registrations = () => {
  const dir = new WorkflowHome(process.env).repositoriesDir;
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};
const confFiles = () => registrations().filter((name) => name.endsWith('.conf'));
const confPath = (name) => path.join(new WorkflowHome(process.env).repositoriesDir, name);

async function register(target, extra = [], cwd = tempDir()) {
  return run(['repo', 'register', ...(target === undefined ? [] : [target]), '--yes', ...extra], { cwd });
}

async function effective(dir) {
  const result = await run(['config', '--json'], { cwd: dir });
  if (result.code !== 0) throw new Error(result.output);
  return JSON.parse(result.output);
}

const areaNames = (config) => config.areas.map((area) => area.name);

describe('repo register', () => {
  it('stores the absolute Git root outside the repository, with areas detected from the layout', async () => {
    const dir = makeRepo();
    const before = snapshot(dir);

    const result = await register(dir);

    expect(result.code).toBe(0);
    expect(result.output).toContain(`Registered ${dir}`);
    const files = confFiles();
    expect(files).toHaveLength(1);
    const text = readFileSync(confPath(files[0]), 'utf8');
    expect(text).toContain(`path:${dir}`);
    expect(text).toContain('[area "web"]');
    expect(text).toContain('[area "api"]');
    expect(snapshot(dir)).toEqual(before);

    const config = await effective(dir);
    expect(config.file).toBe(confPath(files[0]));
    expect(config.matchedBy).toBe(`path:${dir}`);
    expect(areaNames(config)).toEqual(expect.arrayContaining(['web', 'api', 'docs', 'package']));
  });

  it('resolves a subdirectory (and the current directory by default) to the repository root', async () => {
    const dir = makeRepo();
    const result = await register(undefined, [], path.join(dir, 'web'));

    expect(result.code).toBe(0);
    expect(readFileSync(confPath(confFiles()[0]), 'utf8')).toContain(`path:${dir}`);
  });

  it('accepts explicit areas and settings in the existing configuration format', async () => {
    const dir = makeRepo();
    const result = await register(dir, [
      '--area', 'frontend=web/,docs/',
      '--area', 'backend=api/',
      '--scope', 'backend=server',
      '--description', 'frontend=Web client',
      '--type', 'feat',
      '--type', 'deploy: Deployment changes',
      '--set', 'commit.confirm=false',
      '--set', 'workflow.mode=configured',
    ]);

    expect(result.code).toBe(0);
    const config = await effective(dir);
    expect(config.areas).toEqual([
      { name: 'frontend', paths: ['web/', 'docs/'], scope: 'frontend', description: 'Web client' },
      { name: 'backend', paths: ['api/'], scope: 'server' },
    ]);
    expect(config.commit.types.map((entry) => entry.type)).toEqual(['feat', 'deploy']);
    expect(config.commit.confirm).toBe(false);
    expect(config.mode).toBe('configured');
  });

  it('asks before writing and writes nothing when declined', async () => {
    const dir = makeRepo();
    const ui = scriptedUi({ confirmWriteConfig: false });
    const result = await run(['repo', 'register', dir], { cwd: tempDir(), ui });

    expect(result.code).toBe(3);
    expect(ui.called('showConfigProposal')).toHaveLength(1);
    expect(registrations()).toEqual([]);
  });

  it.each([
    ['a path that does not exist', () => path.join(tempDir(), 'missing'), 2, 'Path does not exist'],
    ['a file', () => { const f = path.join(tempDir(), 'file.txt'); writeFileSync(f, 'x'); return f; }, 2, 'Not a directory'],
    ['a directory that is not a Git repository', () => tempDir(), 128, 'Not a Git repository'],
  ])('rejects %s and writes nothing', async (_label, make, code, message) => {
    const target = make();
    const result = await register(target);

    expect(result.code).toBe(code);
    expect(result.output).toContain(message);
    expect(registrations()).toEqual([]);
  });

  it('rejects a bare repository', async () => {
    const bare = tempDir();
    git(bare, ['init', '-q', '--bare']);
    const result = await register(bare);

    expect(result.code).not.toBe(0);
    expect(registrations()).toEqual([]);
  });

  it('refuses a duplicate registration and leaves the existing one unchanged', async () => {
    const dir = makeRepo();
    expect((await register(dir, ['--area', 'one=web/'])).code).toBe(0);
    const [file] = confFiles();
    const before = readFileSync(confPath(file), 'utf8');

    const again = await register(dir, ['--area', 'two=api/']);
    const fromSubdir = await register(path.join(dir, 'api'));

    for (const result of [again, fromSubdir]) {
      expect(result.code).toBe(1);
      expect(result.output).toContain('already registered');
    }
    expect(confFiles()).toEqual([file]);
    expect(readFileSync(confPath(file), 'utf8')).toBe(before);
  });

  it('validates before writing: an invalid setting or area leaves no file behind', async () => {
    const dir = makeRepo();
    const badValue = await register(dir, ['--set', 'workflow.mode=sometimes']);
    const badKey = await register(dir, ['--set', 'repository.match=path:/tmp']);
    const badArea = await register(dir, ['--area', 'all=web/']);

    expect(badValue.code).not.toBe(0);
    expect(badKey.code).toBe(2);
    expect(badArea.code).not.toBe(0);
    expect(registrations()).toEqual([]);
  });
});

describe('repository detection', () => {
  it('explains that an unregistered repository needs registration, with the exact command', async () => {
    const dir = makeRepo();
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');

    const config = await run(['config'], { cwd: dir });
    const optedIn = await run(['add', '.', '--area', 'web', '--yes'], {
      cwd: dir,
      env: { ...process.env, GIT_WORKFLOW_MODE: 'on' },
    });

    expect(config.output).toContain('it is not registered');
    expect(config.output).toContain('git-workflow repo register');
    expect(optedIn.code).toBe(0); // mode "on" (opt-in): runs everywhere, with detected areas
    expect(optedIn.output).toContain('it is not registered');
    expect(optedIn.output).toContain(`git-workflow repo register ${dir}`);
  });

  it('by default, refuses to run the workflow until the repository is registered', async () => {
    const dir = makeRepo();
    expect(existsSync(new WorkflowHome(process.env).globalConfigFile)).toBe(false);
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');

    for (const args of [['commit', '--type', 'feat', '--message', 'x', '--yes'], ['push', '--yes']]) {
      const result = await run(args, { cwd: dir });
      expect(result.code).toBe(2);
      expect(result.output).toContain('This repository is not registered');
    }
    const refused = await run(['add', '.', '--area', 'web', '--yes'], { cwd: dir });
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('This repository is not registered');
    expect(refused.output).toContain('git-workflow repo register');
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('');

    expect((await register(dir, ['--area', 'web=web/'])).code).toBe(0);
    const accepted = await run(['add', '.', '--area', 'web', '--yes'], { cwd: dir });
    expect(accepted.code).toBe(0);
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('web/a.js');
  });

  it('loads the configuration of the right repository among several registered ones', async () => {
    const first = makeRepo('first');
    const second = makeRepo('second');
    const third = makeRepo('third');
    await register(first, ['--area', 'only-first=web/']);
    await register(second, ['--area', 'only-second=api/']);

    expect(areaNames(await effective(first))).toEqual(['only-first']);
    expect(areaNames(await effective(second))).toEqual(['only-second']);
    expect((await effective(third)).file).toBeNull();
    expect(confFiles()).toHaveLength(2);
  });

  it('keeps repositories with identical directory names apart', async () => {
    const one = makeRepo('shop');
    const two = makeRepo('shop');
    expect(path.basename(one)).toBe(path.basename(two));

    await register(one, ['--area', 'one=web/']);
    await register(two, ['--area', 'two=api/']);

    const files = confFiles();
    expect(files).toHaveLength(2);
    expect(files.every((name) => name.startsWith('shop-'))).toBe(true);
    expect(areaNames(await effective(one))).toEqual(['one']);
    expect(areaNames(await effective(two))).toEqual(['two']);

    expect((await run(['repo', 'unregister', one, '--yes'], { cwd: tempDir() })).code).toBe(0);
    expect((await effective(one)).file).toBeNull();
    expect(areaNames(await effective(two))).toEqual(['two']);
  });

  it('gives linked worktrees the configuration of their repository', async () => {
    const dir = makeRepo();
    const worktree = path.join(tempDir('gw-wt-'), 'linked tree');
    git(dir, ['worktree', 'add', '-q', '-b', 'feature/x', worktree]);

    // Registering through the worktree path registers the main working tree.
    const result = await register(worktree, ['--area', 'web=web/']);
    expect(result.code).toBe(0);
    expect(result.output).toContain('linked worktree');
    expect(readFileSync(confPath(confFiles()[0]), 'utf8')).toContain(`path:${dir}`);

    expect(areaNames(await effective(worktree))).toEqual(['web']);
    expect(areaNames(await effective(dir))).toEqual(['web']);
    expect((await register(dir)).output).toContain('already registered');
    expect((await run(['repo', 'show'], { cwd: worktree })).output).toContain(`Repository:     ${dir}`);
  });
});

describe('repo list / show', () => {
  it('lists registrations, marks the current repository and reports missing directories', async () => {
    const first = makeRepo('first');
    const second = makeRepo('second');
    await register(first);
    await register(second, ['--area', 'web=web/']);
    rmSync(second, { recursive: true, force: true });

    const result = await run(['repo', 'list'], { cwd: first });
    expect(result.code).toBe(0);
    expect(result.output).toContain('Registered repositories (2)');
    expect(result.output).toMatch(/\* first-[0-9a-f]{8} /);
    expect(result.output).toContain('directory not found');

    const json = JSON.parse((await run(['repo', 'list', '--json'], { cwd: tempDir() })).output);
    expect(json.map((entry) => entry.paths[0]).sort()).toEqual([first, second].sort());
  });

  it('says so when nothing is registered', async () => {
    const result = await run(['repo', 'list'], { cwd: tempDir() });
    expect(result.code).toBe(0);
    expect(result.output).toContain('No repositories are registered');
  });

  it('shows a registration by path or by name, and explains an unregistered path', async () => {
    const dir = makeRepo();
    await register(dir, ['--area', 'web=web/', '--scope', 'web=client']);
    const name = confFiles()[0].replace(/\.conf$/, '');

    const byPath = await run(['repo', 'show', dir], { cwd: tempDir() });
    const byName = await run(['repo', 'show', name], { cwd: tempDir() });
    const json = JSON.parse((await run(['repo', 'show', '--json'], { cwd: dir })).output);
    const unregistered = await run(['repo', 'show', makeRepo('other')], { cwd: tempDir() });

    for (const result of [byPath, byName]) {
      expect(result.code).toBe(0);
      expect(result.output).toContain(`Registration:   ${name}`);
      expect(result.output).toContain('scope: client');
    }
    expect(json.areas).toEqual([{ name: 'web', paths: ['web/'], scope: 'client' }]);
    expect(unregistered.code).toBe(2);
    expect(unregistered.output).toContain('not registered');
    expect(unregistered.output).toContain('git-workflow repo register');
  });
});

describe('repo update', () => {
  it('changes areas and settings, keeping the rest of the file', async () => {
    const dir = makeRepo();
    await register(dir, ['--area', 'web=web/', '--area', 'api=api/']);
    const file = confPath(confFiles()[0]);
    const before = snapshot(dir);

    const result = await run(
      [
        'repo', 'update', dir,
        '--area', 'docs=docs/',
        '--area', 'web=web/,package.json',
        '--scope', 'api=server',
      ],
      { cwd: tempDir() },
    );
    expect(result.code).toBe(0);
    const config = await effective(dir);
    expect(config.areas).toEqual([
      { name: 'web', paths: ['web/', 'package.json'], scope: 'web' },
      { name: 'api', paths: ['api/'], scope: 'server' },
      { name: 'docs', paths: ['docs/'], scope: 'docs' },
    ]);

    const second = await run(
      ['repo', 'update', '--remove-area', 'api', '--remove-area', 'docs', '--set', 'push.confirm=false', '--set', 'state.ttlHours=6', '--type', 'feat', '--type', 'fix'],
      { cwd: dir },
    );
    expect(second.code).toBe(0);
    const updated = await effective(dir);
    expect(areaNames(updated)).toEqual(['web']);
    expect(updated.push.confirm).toBe(false);
    expect(updated.state.ttlHours).toBe(6);
    expect(updated.commit.types.map((entry) => entry.type)).toEqual(['feat', 'fix']);
    expect(readFileSync(file, 'utf8')).toContain(`path:${dir}`);

    const third = await run(['repo', 'update', '--unset', 'commit.type', '--unset', 'push.confirm'], { cwd: dir });
    expect(third.code).toBe(0);
    const reset = await effective(dir);
    expect(reset.commit.types.length).toBe(11);
    expect(reset.push.confirm).toBe(true);

    expect(snapshot(dir)).toEqual(before);
    expect(registrations().filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('rejects invalid updates and leaves the file byte-for-byte unchanged', async () => {
    const dir = makeRepo();
    await register(dir, ['--area', 'web=web/']);
    const file = confPath(confFiles()[0]);
    const before = readFileSync(file, 'utf8');

    const attempts = [
      ['--set', 'workflow.mode=sometimes'],
      ['--set', 'state.ttlHours=-1'],
      ['--set', 'unknown.key=1'],
      ['--remove-area', 'nope'],
      ['--scope', 'nope=x'],
      ['--area', 'web'],
      ['--area', 'x=docs/', '--remove-area', 'x'],
      [],
    ];
    for (const args of attempts) {
      const result = await run(['repo', 'update', dir, ...args], { cwd: tempDir() });
      expect(result.code, args.join(' ')).not.toBe(0);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(registrations()).toEqual([path.basename(file)]);
  });

  it('refuses to update an unregistered repository', async () => {
    const result = await run(['repo', 'update', makeRepo(), '--area', 'web=web/'], { cwd: tempDir() });
    expect(result.code).toBe(2);
    expect(result.output).toContain('not registered');
    expect(registrations()).toEqual([]);
  });
});

describe('repo unregister', () => {
  it('removes only the configuration, never the repository or its Git files', async () => {
    const dir = makeRepo();
    await register(dir);
    const before = snapshot(dir);

    const declined = await run(['repo', 'unregister', dir], { cwd: tempDir(), ui: scriptedUi({ confirmUnregister: false }) });
    expect(declined.code).toBe(3);
    expect(confFiles()).toHaveLength(1);

    const result = await run(['repo', 'unregister'], { cwd: dir, ui: scriptedUi({ confirmUnregister: true }) });
    expect(result.code).toBe(0);
    expect(result.output).toContain('repository and its Git files were not changed');
    expect(confFiles()).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
    expect((await effective(dir)).file).toBeNull();
  });

  it('unregisters by name, and by path after the repository was deleted', async () => {
    const kept = makeRepo('kept');
    const gone = makeRepo('gone');
    await register(kept);
    await register(gone);
    const keptName = confFiles().find((name) => name.startsWith('kept-')).replace(/\.conf$/, '');
    rmSync(gone, { recursive: true, force: true });

    expect((await run(['repo', 'unregister', gone, '--yes'], { cwd: tempDir() })).code).toBe(0);
    expect((await run(['repo', 'unregister', keptName, '--yes'], { cwd: tempDir() })).code).toBe(0);
    expect(confFiles()).toEqual([]);
    expect(existsSync(kept)).toBe(true);
  });

  it('reports an unknown target', async () => {
    const result = await run(['repo', 'unregister', path.join(tempDir(), 'nowhere'), '--yes'], { cwd: tempDir() });
    expect(result.code).toBe(2);
    expect(result.output).toContain('repo list');
  });
});

describe('repositories stay clean', () => {
  it('a full register → update → add → commit → show → unregister cycle creates no files in the repository', async () => {
    const dir = makeRepo();
    await register(dir, ['--area', 'web=web/']);
    await run(['repo', 'update', '--area', 'api=api/'], { cwd: dir });
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');
    expect((await run(['add', '.', '--area', 'web', '--yes'], { cwd: dir })).code).toBe(0);
    expect((await run(['commit', '--type', 'feat', '--message', 'change web', '--yes'], { cwd: dir })).code).toBe(0);
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('feat(web): change web');
    await run(['repo', 'show'], { cwd: dir });
    await run(['repo', 'unregister', '--yes'], { cwd: dir });

    const tracked = git(dir, ['status', '--porcelain', '--ignored', '--untracked-files=all']);
    expect(tracked).toBe('');
    const gitFiles = Object.keys(snapshot(path.join(dir, '.git')));
    expect(gitFiles.filter((file) => /workflow/i.test(file))).toEqual([]);
    expect(readFileSync(path.join(dir, '.git/config'), 'utf8')).not.toMatch(/workflow/i);
  });
});

describe('repo arguments', () => {
  it.each([
    [['repo'], 'Missing repo command'],
    [['repo', 'frobnicate'], 'Unknown repo command'],
    [['repo', 'list', 'extra'], 'Unexpected argument'],
    [['repo', 'list', '--area', 'x=y'], 'does not accept --area'],
    [['repo', 'unregister', '--set', 'push.confirm=false'], 'does not accept --set'],
  ])('%j is a usage error', async (args, message) => {
    const result = await run(args, { cwd: tempDir() });
    expect(result.code).toBe(2);
    expect(result.output).toContain(message);
  });
});
