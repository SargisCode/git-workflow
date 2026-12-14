import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Registrations } from '../../src/actions/repo/index.js';
import { WorkflowServices } from '../../src/config/services.js';
import { asConfigText, cleanupTemp, effectiveConfig, git, run, scriptedUi, tempDir } from '../helpers/repo.js';
import { WorkflowHome } from '../../src/config/home.js';

afterEach(cleanupTemp);

const FILES = { 'web/a.js': '1\n', 'api/b.js': '1\n', 'docs/c.md': '1\n', 'package.json': '{}\n' };

function makeRepo(name = 'app', files = FILES) {
  const dir = path.join(tempDir('gw-reg-'), name);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'maintenance.auto', 'false']);
  git(dir, ['config', 'gc.auto', '0']);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'chore: initial commit']);
  return dir;
}

function snapshot(dir) {
  const files = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!entry.name.endsWith('.lock')) files[path.relative(dir, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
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

async function register(target, extra = {}, cwd = tempDir()) {
  return run('repo', { subcommand: 'register', target, yes: true, ...extra }, { cwd });
}

const effective = (dir) => effectiveConfig(dir);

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
    expect(text).toContain(`path:${asConfigText(dir)}`);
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
    const result = await register(undefined, {}, path.join(dir, 'web'));

    expect(result.code).toBe(0);
    expect(readFileSync(confPath(confFiles()[0]), 'utf8')).toContain(`path:${asConfigText(dir)}`);
  });

  it('accepts explicit areas and settings in the existing configuration format', async () => {
    const dir = makeRepo();
    const result = await register(dir, { areas: ['frontend=web/,docs/', 'backend=api/'], scopes: ['backend=server'], descriptions: ['frontend=Web client'], types: ['feat', 'deploy: Deployment changes'], set: ['commit.confirm=false', 'workflow.mode=configured'] });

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
    const result = await run('repo', { subcommand: 'register', target: dir }, { cwd: tempDir(), ui });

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
    expect((await register(dir, { areas: ['one=web/'] })).code).toBe(0);
    const [file] = confFiles();
    const before = readFileSync(confPath(file), 'utf8');

    const again = await register(dir, { areas: ['two=api/'] });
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
    const badValue = await register(dir, { set: ['workflow.mode=sometimes'] });
    const badKey = await register(dir, { set: ['repository.match=path:/tmp'] });
    const badArea = await register(dir, { areas: ['all=web/'] });

    expect(badValue.code).not.toBe(0);
    expect(badKey.code).toBe(2);
    expect(badArea.code).not.toBe(0);
    expect(registrations()).toEqual([]);
  });
});

describe('repository detection', () => {
  it('explains that an unregistered repository needs registration', async () => {
    const dir = makeRepo();
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');

    const optedIn = await run('add', { areas: ['web'], yes: true }, {
      cwd: dir,
      env: { ...process.env, GIT_WORKFLOW_MODE: 'on' },
    });

    expect(optedIn.code).toBe(0);
    expect(optedIn.output).toContain('it is not registered');
    expect(optedIn.output).toContain('Register it to configure its components');
  });

  it('by default, refuses to run the workflow until the repository is registered', async () => {
    const dir = makeRepo();
    expect(existsSync(new WorkflowHome(process.env).globalConfigFile)).toBe(false);
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');

    for (const [action, options] of [['commit', { type: 'feat', message: 'x', yes: true }], ['push', { yes: true }]]) {
      const result = await run(action, options, { cwd: dir });
      expect(result.code).toBe(2);
      expect(result.output).toContain('This repository is not registered');
    }
    const refused = await run('add', { areas: ['web'], yes: true }, { cwd: dir });
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('This repository is not registered');
    expect(refused.output).toContain('Register it (the configuration is stored in');
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('');

    expect((await register(dir, { areas: ['web=web/'] })).code).toBe(0);
    const accepted = await run('add', { areas: ['web'], yes: true }, { cwd: dir });
    expect(accepted.code).toBe(0);
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('web/a.js');
  });

  it('loads the configuration of the right repository among several registered ones', async () => {
    const first = makeRepo('first');
    const second = makeRepo('second');
    const third = makeRepo('third');
    await register(first, { areas: ['only-first=web/'] });
    await register(second, { areas: ['only-second=api/'] });

    expect(areaNames(await effective(first))).toEqual(['only-first']);
    expect(areaNames(await effective(second))).toEqual(['only-second']);
    expect((await effective(third)).file).toBeNull();
    expect(confFiles()).toHaveLength(2);
  });

  it('keeps repositories with identical directory names apart', async () => {
    const one = makeRepo('shop');
    const two = makeRepo('shop');
    expect(path.basename(one)).toBe(path.basename(two));

    await register(one, { areas: ['one=web/'] });
    await register(two, { areas: ['two=api/'] });

    const files = confFiles();
    expect(files).toHaveLength(2);
    expect(files.every((name) => name.startsWith('shop-'))).toBe(true);
    expect(areaNames(await effective(one))).toEqual(['one']);
    expect(areaNames(await effective(two))).toEqual(['two']);

    expect((await run('repo', { subcommand: 'unregister', target: one, yes: true }, { cwd: tempDir() })).code).toBe(0);
    expect((await effective(one)).file).toBeNull();
    expect(areaNames(await effective(two))).toEqual(['two']);
  });

  it('gives linked worktrees the configuration of their repository', async () => {
    const dir = makeRepo();
    const worktree = path.join(tempDir('gw-wt-'), 'linked tree');
    git(dir, ['worktree', 'add', '-q', '-b', 'feature/x', worktree]);

    const result = await register(worktree, { areas: ['web=web/'] });
    expect(result.code).toBe(0);
    expect(result.output).toContain('linked worktree');
    expect(readFileSync(confPath(confFiles()[0]), 'utf8')).toContain(`path:${asConfigText(dir)}`);

    expect(areaNames(await effective(worktree))).toEqual(['web']);
    expect(areaNames(await effective(dir))).toEqual(['web']);
    expect((await register(dir)).output).toContain('already registered');
    expect((await effective(worktree)).file).toBe(confPath(confFiles()[0]));
  });
});

describe('registration listing', () => {
  it('lists registrations with their paths and areas, and reports missing directories', async () => {
    const first = makeRepo('first');
    const second = makeRepo('second');
    await register(first);
    await register(second, { areas: ['web=web/'], noDetect: true });
    rmSync(second, { recursive: true, force: true });

    const entries = await new Registrations(new WorkflowServices(process.env)).describe();
    const byPath = Object.fromEntries(entries.map((entry) => [entry.paths[0], entry]));
    expect(Object.keys(byPath).sort()).toEqual([first, second].sort());
    expect(byPath[first]).toMatchObject({ exists: true });
    expect(byPath[first].name).toMatch(/^first-[0-9a-f]{8}$/);
    expect(byPath[second]).toMatchObject({ exists: false, areas: ['web'] });
  });

  it('is empty when nothing is registered', async () => {
    expect(await new Registrations(new WorkflowServices(process.env)).describe()).toEqual([]);
  });
});

describe('repo update', () => {
  it('changes areas and settings, keeping the rest of the file', async () => {
    const dir = makeRepo();
    await register(dir, { areas: ['web=web/', 'api=api/'] });
    const file = confPath(confFiles()[0]);
    const before = snapshot(dir);

    const result = await run(
      'repo',
      { subcommand: 'update', target: dir, areas: ['docs=docs/', 'web=web/,package.json'], scopes: ['api=server'] },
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
      'repo', { subcommand: 'update', removeAreas: ['api', 'docs'], types: ['feat', 'fix'], set: ['push.confirm=false', 'state.ttlHours=6'] },
      { cwd: dir },
    );
    expect(second.code).toBe(0);
    const updated = await effective(dir);
    expect(areaNames(updated)).toEqual(['web']);
    expect(updated.push.confirm).toBe(false);
    expect(updated.state.ttlHours).toBe(6);
    expect(updated.commit.types.map((entry) => entry.type)).toEqual(['feat', 'fix']);
    expect(readFileSync(file, 'utf8')).toContain(`path:${asConfigText(dir)}`);

    const third = await run('repo', { subcommand: 'update', unset: ['commit.type', 'push.confirm'] }, { cwd: dir });
    expect(third.code).toBe(0);
    const reset = await effective(dir);
    expect(reset.commit.types.length).toBe(11);
    expect(reset.push.confirm).toBe(true);

    expect(snapshot(dir)).toEqual(before);
    expect(registrations().filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('rejects invalid updates and leaves the file byte-for-byte unchanged', async () => {
    const dir = makeRepo();
    await register(dir, { areas: ['web=web/'] });
    const file = confPath(confFiles()[0]);
    const before = readFileSync(file, 'utf8');

    const attempts = [
      { set: ['workflow.mode=sometimes'] },
      { set: ['state.ttlHours=-1'] },
      { set: ['unknown.key=1'] },
      { removeAreas: ['nope'] },
      { scopes: ['nope=x'] },
      { areas: ['web'] },
      { areas: ['x=docs/'], removeAreas: ['x'] },
      {},
    ];
    for (const options of attempts) {
      const result = await run('repo', { subcommand: 'update', target: dir, ...options }, { cwd: tempDir() });
      expect(result.code, JSON.stringify(options)).not.toBe(0);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(registrations()).toEqual([path.basename(file)]);
  });

  it('refuses to update an unregistered repository', async () => {
    const result = await run('repo', { subcommand: 'update', target: makeRepo(), areas: ['web=web/'] }, { cwd: tempDir() });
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

    const declined = await run('repo', { subcommand: 'unregister', target: dir }, { cwd: tempDir(), ui: scriptedUi({ confirmUnregister: false }) });
    expect(declined.code).toBe(3);
    expect(confFiles()).toHaveLength(1);

    const result = await run('repo', { subcommand: 'unregister' }, { cwd: dir, ui: scriptedUi({ confirmUnregister: true }) });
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

    expect((await run('repo', { subcommand: 'unregister', target: gone, yes: true }, { cwd: tempDir() })).code).toBe(0);
    expect((await run('repo', { subcommand: 'unregister', target: keptName, yes: true }, { cwd: tempDir() })).code).toBe(0);
    expect(confFiles()).toEqual([]);
    expect(existsSync(kept)).toBe(true);
  });

  it('reports an unknown target', async () => {
    const result = await run('repo', { subcommand: 'unregister', target: path.join(tempDir(), 'nowhere'), yes: true }, { cwd: tempDir() });
    expect(result.code).toBe(2);
    expect(result.output).toContain('See the registered repositories');
  });
});

describe('repositories stay clean', () => {
  it('a full register → update → add → commit → show → unregister cycle creates no files in the repository', async () => {
    const dir = makeRepo();
    await register(dir, { areas: ['web=web/'] });
    await run('repo', { subcommand: 'update', areas: ['api=api/'] }, { cwd: dir });
    writeFileSync(path.join(dir, 'web/a.js'), 'changed\n');
    expect((await run('add', { areas: ['web'], yes: true }, { cwd: dir })).code).toBe(0);
    expect((await run('commit', { yes: true, type: 'feat', message: 'change web' }, { cwd: dir })).code).toBe(0);
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('feat(web): change web');
    await run('repo', { subcommand: 'unregister', yes: true }, { cwd: dir });

    const tracked = git(dir, ['status', '--porcelain', '--ignored', '--untracked-files=all']);
    expect(tracked).toBe('');
    const gitFiles = Object.keys(snapshot(path.join(dir, '.git')));
    expect(gitFiles.filter((file) => /workflow/i.test(file))).toEqual([]);
    expect(readFileSync(path.join(dir, '.git/config'), 'utf8')).not.toMatch(/workflow/i);
  });
});

describe('repository actions', () => {
  it.each([
    [{}, 'Missing repository action'],
    [{ subcommand: 'frobnicate' }, 'Unknown repository action'],
  ])('%j is a usage error', async (options, message) => {
    const result = await run('repo', options, { cwd: tempDir() });
    expect(result.code).toBe(2);
    expect(result.output).toContain(message);
  });
});
