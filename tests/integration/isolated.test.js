import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIXTURES,
  PACKAGE_ROOT,
  cleanupTemp,
  createRepo,
  repositoryId,
  run,
  scriptedUi,
  tempDir,
} from '../helpers/repo.js';
import { StagingDirectory } from '../../src/staging/directory.js';
import { StagingLock } from '../../src/staging/lock.js';

afterEach(cleanupTemp);

/**
 * Isolated staging areas: one independent index per component, one commit manager.
 * Component names are arbitrary; they come only from the configuration below.
 */

const BIG = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
const FILES = {
  'front/src/App.tsx': 'app 1\n',
  'front/src/styles.css': 'css 1\n',
  'back/src/users.ts': 'users 1\n',
  'back/src/auth.ts': 'auth 1\n',
  'back/big.txt': BIG,
  'infra/deploy.yml': 'deploy 1\n',
  'docks/Dockerfile': 'FROM node\n',
  'docs/guide.md': '# Guide\n',
  '.github/workflows/ci.yml': 'on: push\n',
  'package.json': '{}\n',
  'README.md': '# Readme\n',
};
const CONFIG = {
  areas: {
    front: { paths: ['front/'] },
    back: { paths: ['back/'] },
    infra: { paths: ['infra/'] },
    docks: { paths: ['docks/'], scope: 'docker' },
    docs: { paths: ['docs/'] },
    shared: { paths: ['package.json', '.github/'], scope: 'repo' },
  },
  staging: { mode: 'isolated' },
};

const SHELL = { ...process.env, GIT_WORKFLOW_SHELL: 'zsh' };

function makeRepo(options = {}) {
  return createRepo({ files: FILES, config: CONFIG, ...options });
}

/** "git add <args>" exactly as the shell integration runs it. */
const gitAdd = (repo, ...args) => run(['add', ...args], { cwd: repo.dir, env: SHELL });

/** Staged files per component: { front: ['front/src/App.tsx'], ... } (empty areas omitted). */
async function areas(repo) {
  const result = await run(['staged', '--json'], { cwd: repo.dir });
  if (result.code !== 0) throw new Error(result.output);
  const parsed = JSON.parse(result.output);
  return Object.fromEntries(
    parsed.areas.filter((area) => area.files.length).map((area) => [area.name, area.files.map((file) => file.path).sort()]),
  );
}

const commitFiles = (repo, rev = 'HEAD') =>
  repo.git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', rev]).split('\n').filter(Boolean).sort();

const areaIndex = (repo, name) => path.join(StagingDirectory.of({ id: repositoryId(repo.dir), git: { env: process.env } }).path, `${name}.index`);

const commit = (repo, component, message = 'change') =>
  run(['commit', '--area', component, '--type', 'feat', '--message', message, '--yes'], { cwd: repo.dir });

describe('Scenario A: several components staged, commit only one', () => {
  it('commits exactly "back"; front and infra stay staged in their own areas', async () => {
    const repo = makeRepo();
    repo.write('front/src/App.tsx', 'app 2\n');
    repo.write('front/src/styles.css', 'css 2\n');
    repo.write('back/src/users.ts', 'users 2\n');
    repo.write('back/src/auth.ts', 'auth 2\n');
    repo.write('infra/deploy.yml', 'deploy 2\n');

    for (const dir of ['front/', 'back/', 'infra/']) expect((await gitAdd(repo, dir)).code).toBe(0);
    // Git's own (shared) index is not used at all.
    expect(repo.staged()).toEqual([]);
    expect(await areas(repo)).toEqual({
      front: ['front/src/App.tsx', 'front/src/styles.css'],
      back: ['back/src/auth.ts', 'back/src/users.ts'],
      infra: ['infra/deploy.yml'],
    });
    const frontIndex = readFileSync(areaIndex(repo, 'front'));
    const infraIndex = readFileSync(areaIndex(repo, 'infra'));
    const frontDiff = (await run(['staged', 'front', '--diff'], { cwd: repo.dir })).output;

    const ui = scriptedUi({
      selectComponent: 'back',
      selectCommitType: 'feat',
      inputDescription: 'user endpoints',
      confirmCommit: 'yes',
    });
    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    // Only components with staged changes, in configuration order; nothing pre-selected.
    const offered = ui.called('selectComponent')[0].options.components;
    expect(offered.map((component) => [component.name, component.count])).toEqual([
      ['front', 2],
      ['back', 2],
      ['infra', 1],
    ]);
    expect(ui.called('showComponentReview')[0].options.name).toBe('back');
    expect(commitFiles(repo)).toEqual(['back/src/auth.ts', 'back/src/users.ts']);
    expect(repo.lastMessage()).toBe('feat(back): user endpoints');
    // The commit did not write the other components' indexes ...
    expect(readFileSync(areaIndex(repo, 'front'))).toEqual(frontIndex);
    expect(readFileSync(areaIndex(repo, 'infra'))).toEqual(infraIndex);
    expect(existsSync(areaIndex(repo, 'back'))).toBe(false);
    // ... and once re-based onto the new HEAD, they stage exactly the same changes.
    expect(await areas(repo)).toEqual({
      front: ['front/src/App.tsx', 'front/src/styles.css'],
      infra: ['infra/deploy.yml'],
    });
    expect((await run(['staged', 'front', '--diff'], { cwd: repo.dir })).output).toBe(frontDiff);
    // Shared index follows HEAD for the committed paths: no phantom staged "undo".
    expect(repo.git(['status', '--porcelain']).split('\n').sort()).toEqual([
      ' M front/src/App.tsx',
      ' M front/src/styles.css',
      ' M infra/deploy.yml',
    ]);
  });
});

describe('Scenario B: sequential commits', () => {
  it('front, then infra, then back: one component per commit, linear history', async () => {
    const repo = makeRepo();
    const base = repo.head();
    repo.write('front/src/App.tsx', 'app 2\n');
    repo.write('infra/deploy.yml', 'deploy 2\n');
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'front', 'infra', 'back'); // one command, three areas

    expect((await commit(repo, 'front')).code).toBe(0);
    const first = repo.head();
    expect((await commit(repo, 'infra')).code).toBe(0);
    const second = repo.head();
    expect((await commit(repo, 'back')).code).toBe(0);

    expect(commitFiles(repo, first)).toEqual(['front/src/App.tsx']);
    expect(commitFiles(repo, second)).toEqual(['infra/deploy.yml']);
    expect(commitFiles(repo)).toEqual(['back/src/users.ts']);
    expect(repo.git(['rev-list', '--parents', '-n', '3', 'HEAD']).split('\n')).toEqual([
      `${repo.head()} ${second}`,
      `${second} ${first}`,
      `${first} ${base}`,
    ]);
    // Each commit kept the earlier ones: HEAD has all three changes.
    expect(repo.git(['show', 'HEAD:front/src/App.tsx'])).toBe('app 2');
    expect(repo.git(['show', 'HEAD:infra/deploy.yml'])).toBe('deploy 2');
    expect(await areas(repo)).toEqual({});
    expect(repo.git(['status', '--porcelain'])).toBe('');
  });
});

describe('Scenario C: unstaged changes are never committed', () => {
  it('only the staged file of the one staged component enters the commit', async () => {
    const repo = makeRepo();
    repo.write('front/src/App.tsx', 'app 2\n');
    repo.write('back/src/users.ts', 'users 2\n');
    repo.write('back/src/auth.ts', 'auth 2\n');
    repo.write('infra/new.yml', 'untracked\n');
    await gitAdd(repo, 'back/src/users.ts');

    expect((await commit(repo, 'back')).code).toBe(0);

    expect(commitFiles(repo)).toEqual(['back/src/users.ts']);
    expect(repo.git(['status', '--porcelain', '--untracked-files=all']).split('\n').sort()).toEqual([
      ' M back/src/auth.ts',
      ' M front/src/App.tsx',
      '?? infra/new.yml',
    ]);
    expect(repo.read('back/src/auth.ts')).toBe('auth 2\n');
  });
});

const python =
  spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0 ? 'python3' : null;

describe.skipIf(!python)('Scenario D: partial staging (hunks), typed into a real terminal', () => {
  it('"git-workflow stage -p" puts only the chosen hunk into the component area', async () => {
    const repo = makeRepo();
    const lines = BIG.split('\n');
    lines[1] = 'line 2 CHANGED';
    lines[27] = 'line 28 CHANGED';
    repo.write('back/big.txt', lines.join('\n'));
    const steps = path.join(tempDir('gw-pty-'), 'steps.json');
    writeFileSync(steps, JSON.stringify([['Stage this hunk', 'y\r'], ['Stage this hunk', 'n\r']]));

    const pty = spawnSync(
      python,
      [path.join(FIXTURES, 'pty-driver.py'), steps, '--', process.execPath, path.join(PACKAGE_ROOT, 'bin/git-workflow.js'), 'stage', '-p', 'back/big.txt'],
      { cwd: repo.dir, encoding: 'utf8', env: { ...process.env, TERM: 'xterm-256color' }, timeout: 60_000 },
    );
    expect(pty.status, pty.stdout).toBe(0);
    expect(repo.staged()).toEqual([]); // the shared index is untouched

    expect((await commit(repo, 'back')).code).toBe(0);
    const committed = repo.git(['diff', 'HEAD^', 'HEAD']);
    expect(committed).toContain('+line 2 CHANGED');
    expect(committed).not.toContain('line 28 CHANGED');
    expect(repo.git(['diff'])).toContain('+line 28 CHANGED');
  });
});

describe('Scenario E: shared and root-level files', () => {
  it('root files go to their configured component; unassigned files are refused unless --to names one', async () => {
    const repo = makeRepo();
    repo.write('package.json', '{ "v": 2 }\n');
    repo.write('.github/workflows/ci.yml', 'on: [push]\n');
    repo.write('README.md', '# Readme 2\n');
    repo.write('back/src/users.ts', 'users 2\n');

    const refused = await run(['stage', '.'], { cwd: repo.dir });
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('README.md  (in no component)');
    expect(await areas(repo)).toEqual({}); // all or nothing

    expect((await gitAdd(repo, 'package.json', '.github', 'back')).code).toBe(0);
    expect((await gitAdd(repo, '--to', 'docs', 'README.md')).code).toBe(0);
    expect(await areas(repo)).toEqual({
      back: ['back/src/users.ts'],
      docs: ['README.md'],
      shared: ['.github/workflows/ci.yml', 'package.json'],
    });

    expect((await commit(repo, 'back')).code).toBe(0);
    expect(commitFiles(repo)).toEqual(['back/src/users.ts']);
    expect((await commit(repo, 'shared')).code).toBe(0);
    expect(commitFiles(repo)).toEqual(['.github/workflows/ci.yml', 'package.json']);
    expect(repo.lastMessage()).toBe('feat(repo): change');
    expect(await areas(repo)).toEqual({ docs: ['README.md'] });
  });
});

describe('Scenario F: HEAD moves', () => {
  it('remaining areas are re-based onto the new HEAD and commit cleanly on top of it', async () => {
    const repo = makeRepo();
    repo.write('front/src/App.tsx', 'app 2\n');
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'front', 'back');
    await commit(repo, 'back');
    const backCommit = repo.head();

    // A native commit elsewhere, and a commit on another branch: the area follows HEAD.
    repo.write('docs/guide.md', '# Guide 2\n');
    repo.git(['commit', '-q', '-m', 'docs: native commit', '--', 'docs/guide.md']);
    repo.git(['switch', '-q', '-c', 'topic']);

    const listed = JSON.parse((await run(['staged', '--json'], { cwd: repo.dir })).output);
    expect(listed.areas.find((area) => area.name === 'front')).toMatchObject({
      files: [{ status: 'M', path: 'front/src/App.tsx' }],
      conflicts: [],
    });

    expect((await commit(repo, 'front')).code).toBe(0);
    expect(commitFiles(repo)).toEqual(['front/src/App.tsx']);
    expect(repo.git(['rev-parse', 'HEAD~2'])).toBe(backCommit);
    // Nothing from earlier commits was reverted.
    expect(repo.git(['show', 'HEAD:back/src/users.ts'])).toBe('users 2');
    expect(repo.git(['show', 'HEAD:docs/guide.md'])).toBe('# Guide 2');
  });

  it('a staged path that HEAD changed too is reported as out of date, never guessed', async () => {
    const repo = makeRepo();
    repo.write('front/src/App.tsx', 'app staged\n');
    repo.write('front/src/styles.css', 'css staged\n');
    await gitAdd(repo, 'front');
    // Someone commits a different version of App.tsx natively.
    repo.write('front/src/App.tsx', 'app from elsewhere\n');
    repo.git(['commit', '-q', '-m', 'native', '--', 'front/src/App.tsx']);
    const index = readFileSync(areaIndex(repo, 'front'));
    const head = repo.head();

    const refused = await commit(repo, 'front');
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain('"front" staging area is out of date');
    expect(refused.output).toContain('front/src/App.tsx');
    expect(repo.head()).toBe(head);
    expect(readFileSync(areaIndex(repo, 'front'))).toEqual(index);

    // Resolve by dropping that path from the area; the other staged file survives.
    expect((await run(['unstage', '--area', 'front', 'front/src/App.tsx'], { cwd: repo.dir })).code).toBe(0);
    expect(await areas(repo)).toEqual({ front: ['front/src/styles.css'] });
    expect((await commit(repo, 'front')).code).toBe(0);
    expect(commitFiles(repo)).toEqual(['front/src/styles.css']);
    expect(repo.git(['show', 'HEAD:front/src/App.tsx'])).toBe('app from elsewhere');
  });
});

describe('Scenario G: failures never lose staged work', () => {
  function hook(repo, script) {
    const file = path.join(repo.dir, '.git/hooks/pre-commit');
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
  }

  it('a rejected or interrupted commit leaves the area, HEAD and the shared index as they were', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'back');
    const head = repo.head();
    const index = readFileSync(areaIndex(repo, 'back'));
    const shared = repo.index();

    for (const code of [1, 130]) {
      hook(repo, `exit ${code}`);
      const result = await commit(repo, 'back');
      expect(result.code).not.toBe(0);
      expect(result.output).toContain('"back" staging area is unchanged');
    }
    expect(repo.head()).toBe(head);
    expect(readFileSync(areaIndex(repo, 'back'))).toEqual(index);
    expect(repo.index()).toBe(shared);

    rmSync(path.join(repo.dir, '.git/hooks/pre-commit'));
    expect((await commit(repo, 'back')).code).toBe(0);
  });

  it('runs hooks against the component commit (a formatter hook is honoured)', async () => {
    const repo = makeRepo();
    hook(repo, 'printf "users formatted\\n" > back/src/users.ts\ngit add back/src/users.ts');
    repo.write('back/src/users.ts', 'users 2\n');
    repo.write('front/src/App.tsx', 'app 2\n');
    await gitAdd(repo, 'back', 'front');

    expect((await commit(repo, 'back')).code).toBe(0);
    expect(repo.git(['show', 'HEAD:back/src/users.ts'])).toBe('users formatted');
    expect(commitFiles(repo)).toEqual(['back/src/users.ts']);
    expect(await areas(repo)).toEqual({ front: ['front/src/App.tsx'] });
  });

  it('refuses to commit an area that changed after it was reviewed; a moved HEAD alone is fine', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    repo.write('front/src/App.tsx', 'app 2\n');
    await gitAdd(repo, 'back/src/users.ts');
    await gitAdd(repo, 'front');
    const head = repo.head();

    // Another terminal stages more into "back" while the description is being typed.
    const ui = scriptedUi({
      selectComponent: 'back',
      selectCommitType: 'feat',
      inputDescription: async () => {
        repo.write('back/src/auth.ts', 'auth 2\n');
        expect((await gitAdd(repo, 'back/src/auth.ts')).code).toBe(0);
        return 'user endpoints';
      },
      confirmCommit: 'yes',
    });
    const refused = await run(['commit'], { cwd: repo.dir, ui });
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain('changed while the commit was being prepared');
    expect(repo.head()).toBe(head);
    expect((await areas(repo)).back).toEqual(['back/src/auth.ts', 'back/src/users.ts']);

    // Another component committed meanwhile: "back" itself is unchanged, so it commits.
    const moved = scriptedUi({
      selectComponent: 'back',
      selectCommitType: 'feat',
      inputDescription: async () => {
        expect((await commit(repo, 'front')).code).toBe(0);
        return 'user endpoints';
      },
      confirmCommit: 'yes',
    });
    const result = await run(['commit'], { cwd: repo.dir, ui: moved });
    expect(result.code, result.output).toBe(0);
    expect(commitFiles(repo)).toEqual(['back/src/auth.ts', 'back/src/users.ts']);
    expect(repo.git(['rev-list', '--count', 'HEAD'])).toBe('3');
  });

  it('refuses while another git-workflow process holds the lock; takes over a stale lock', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'back');
    const lock = path.join(path.dirname(areaIndex(repo, 'back')), '.lock');

    writeFileSync(lock, String(process.pid)); // a live process
    const busy = await gitAdd(repo, 'front');
    expect(busy.code).not.toBe(0);
    expect(busy.output).toContain('Another git-workflow staging operation is running');
    expect((await commit(repo, 'back')).code).not.toBe(0);
    expect(repo.git(['rev-list', '--count', 'HEAD'])).toBe('1');

    writeFileSync(lock, '999999999'); // a process that does not exist
    expect((await commit(repo, 'back')).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it('never deletes a lock that a live process created, even when it looks stale or empty', async () => {
    const repo = makeRepo();
    repo.write('front/src/App.tsx', 'app 2\n');
    await gitAdd(repo, 'back'); // creates the staging directory
    const lock = path.join(path.dirname(areaIndex(repo, 'back')), '.lock');

    // Two processes saw the same dead owner; the first one already took the lock over.
    writeFileSync(lock, String(process.pid));
    StagingLock.removeStale(lock, '999999999');
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));

    // A lock that is being created (no process id written yet) is held, not stale...
    writeFileSync(lock, '');
    const busy = await gitAdd(repo, 'front');
    expect(busy.code).not.toBe(0);
    expect(busy.output).toContain('Another git-workflow staging operation is running');
    // ...until it is old: then it is taken over.
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect((await gitAdd(repo, 'front')).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it('refuses component commits during a merge, and keeps every area', async () => {
    const repo = makeRepo();
    repo.git(['switch', '-q', '-c', 'other']);
    repo.write('docs/guide.md', 'other\n');
    repo.git(['commit', '-q', '-am', 'other']);
    repo.git(['switch', '-q', 'main']);
    repo.write('docs/guide.md', 'main\n');
    repo.git(['commit', '-q', '-am', 'main']);
    spawnSync('git', ['merge', 'other'], { cwd: repo.dir }); // conflicts
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'back');

    const result = await commit(repo, 'back');

    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/merge is in progress|unresolved merge conflicts/);
    expect(await areas(repo)).toEqual({ back: ['back/src/users.ts'] });
  });

  it('reports unreadable metadata and objects removed by gc instead of committing garbage', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    repo.write('front/src/App.tsx', 'a brand new blob\n');
    await gitAdd(repo, 'back', 'front');

    const meta = areaIndex(repo, 'back').replace(/\.index$/, '.json');
    writeFileSync(meta, '{ not json');
    const corrupt = await commit(repo, 'back');
    expect(corrupt.code).not.toBe(0);
    expect(corrupt.output).toContain('no readable metadata');
    expect(existsSync(areaIndex(repo, 'back'))).toBe(true);

    const oid = repo.git(['hash-object', 'front/src/App.tsx']);
    rmSync(path.join(repo.dir, '.git/objects', oid.slice(0, 2), oid.slice(2)));
    const missing = await commit(repo, 'front');
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain('no longer exist');
    expect(repo.git(['rev-list', '--count', 'HEAD'])).toBe('1');
  });

  it('keeps changes staged natively in Git\'s shared index', async () => {
    const repo = makeRepo();
    repo.write('docs/guide.md', '# natively staged\n');
    repo.git(['add', 'docs/guide.md']);
    const before = repo.git(['ls-files', '--stage', 'docs/guide.md']);
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'back');

    expect((await commit(repo, 'back')).code).toBe(0);

    expect(commitFiles(repo)).toEqual(['back/src/users.ts']);
    expect(repo.git(['ls-files', '--stage', 'docs/guide.md'])).toBe(before);
    expect(repo.staged()).toEqual(['M\tdocs/guide.md']);
  });
});

describe('commands and safety rails', () => {
  it('git add refuses forms that would bypass the components; other repositories get native git add', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    const refused = await gitAdd(repo, '-A');
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('command git add -A');
    expect(repo.staged()).toEqual([]);

    const plain = createRepo(); // registered, shared staging
    plain.write('backend/server.js', 'changed\n');
    expect((await gitAdd(plain, 'backend/server.js')).code).toBe(0);
    expect(plain.staged()).toEqual(['M\tbackend/server.js']);
  });

  it('"git add ." keeps its menu and stages the chosen area into that component only', async () => {
    const repo = makeRepo();
    repo.write('front/src/App.tsx', 'app 2\n');
    repo.write('back/src/users.ts', 'users 2\n');

    const ui = scriptedUi({ selectArea: 'front', confirmStaging: true });
    const result = await run(['add', '.'], { cwd: repo.dir, ui, env: SHELL });

    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Staged into component staging areas: front (1)');
    expect(await areas(repo)).toEqual({ front: ['front/src/App.tsx'] });
    expect(repo.staged()).toEqual([]);
  });

  it('unstage removes paths or clears an area without touching the working tree', async () => {
    const repo = makeRepo();
    repo.write('front/src/App.tsx', 'app 2\n');
    repo.write('front/src/styles.css', 'css 2\n');
    repo.write('infra/deploy.yml', 'deploy 2\n');
    await gitAdd(repo, 'front', 'infra');

    expect((await run(['unstage', 'front/src/App.tsx'], { cwd: repo.dir })).code).toBe(0);
    expect(await areas(repo)).toEqual({ front: ['front/src/styles.css'], infra: ['infra/deploy.yml'] });
    expect((await run(['unstage', '--area', 'infra'], { cwd: repo.dir })).code).toBe(0);
    expect(await areas(repo)).toEqual({ front: ['front/src/styles.css'] });
    expect(repo.read('infra/deploy.yml')).toBe('deploy 2\n');
    expect(repo.read('front/src/App.tsx')).toBe('app 2\n');
  });

  it('staged lists every area, and shows one area\'s files and diff', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'back');

    const list = await run(['staged'], { cwd: repo.dir });
    expect(list.output).toMatch(/back +1 staged file/);
    expect(list.output).toMatch(/front +no staged changes/);
    const files = await run(['staged', 'back'], { cwd: repo.dir });
    expect(files.output).toContain('M  back/src/users.ts');
    const diff = await run(['staged', 'back', '--diff'], { cwd: repo.dir });
    expect(diff.output).toContain('+users 2');
  });

  it('handles renames, deletions, new files and names with spaces', async () => {
    const repo = makeRepo();
    repo.rename('back/src/auth.ts', 'back/src/login.ts');
    repo.remove('back/src/users.ts');
    repo.write('back/src/new file.ts', 'new\n');
    await gitAdd(repo, 'back');

    expect((await commit(repo, 'back')).code).toBe(0);
    expect(repo.git(['show', '--name-status', '-M', '--format=', 'HEAD']).split('\n').sort()).toEqual([
      'A\tback/src/new file.ts',
      'D\tback/src/users.ts',
      'R100\tback/src/auth.ts\tback/src/login.ts',
    ]);
    expect(repo.git(['status', '--porcelain'])).toBe('');
  });

  it('works before the first commit', async () => {
    const repo = makeRepo({ commit: false });
    await gitAdd(repo, 'front', 'back');
    expect((await commit(repo, 'front')).code).toBe(0);
    expect(commitFiles(repo)).toEqual(['front/src/App.tsx', 'front/src/styles.css']);
    expect((await areas(repo)).back).toHaveLength(3);
  });

  it('rejects --path and several components in one commit; commands need isolated mode', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'back');
    expect((await run(['commit', '--path', 'back', '-t', 'feat', '-m', 'x', '--yes'], { cwd: repo.dir })).code).toBe(2);
    expect((await run(['commit', '--area', 'back', '--area', 'front', '-t', 'feat', '-m', 'x', '--yes'], { cwd: repo.dir })).code).toBe(2);

    const plain = createRepo();
    const result = await run(['stage', 'backend'], { cwd: plain.dir });
    expect(result.code).toBe(2);
    expect(result.output).toContain('staging.mode=isolated');
  });

  it('stores nothing inside the repository', async () => {
    const repo = makeRepo();
    repo.write('back/src/users.ts', 'users 2\n');
    await gitAdd(repo, 'back');
    expect(areaIndex(repo, 'back').startsWith(repo.dir)).toBe(false);
    expect(repo.git(['status', '--porcelain', '--ignored', '--untracked-files=all'])).toBe(' M back/src/users.ts');
  });
});
