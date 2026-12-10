import { spawnSync } from 'node:child_process';
import { chmodSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIXTURES,
  PACKAGE_ROOT,
  cleanupTemp,
  createRepo,
  run,
  scriptedUi,
  tempDir,
} from '../helpers/repo.js';

afterEach(cleanupTemp);

/**
 * Committing only part of what is staged, and staging any directory, file or hunk.
 * Directory names are arbitrary: nothing here is specific to frontend/backend.
 */

const FILES = {
  'frontend/app.js': 'app 1\n',
  'frontend/styles.css': 'body {}\n',
  'backend/server.js': 'server 1\n',
  'infrastructure/main.tf': 'resource 1\n',
  'docker/Dockerfile': 'FROM node\n',
  '.github/workflows/ci.yml': 'on: push\n',
  'docs/guide.md': '# Guide\n',
  'docs/my notes.md': 'notes\n',
  'config.yaml': 'a: 1\n',
  'big.txt': Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n',
};
const AREAS = {
  areas: {
    frontend: { paths: ['frontend/'] },
    backend: { paths: ['backend/'] },
    infrastructure: { paths: ['infrastructure/'], scope: 'infra' },
    docker: { paths: ['docker/'] },
    ci: { paths: ['.github/'] },
    docs: { paths: ['docs/'] },
    config: { paths: ['config.yaml'] },
  },
};

function makeRepo() {
  return createRepo({ files: FILES, config: AREAS });
}

const COMMIT = ['commit', '--type', 'feat', '--message', 'change', '--yes'];

/** Files changed by the last commit (git show --stat / git diff HEAD^ HEAD). */
function lastCommitFiles(repo) {
  return repo.git(['diff', '--name-only', 'HEAD^', 'HEAD']).split('\n').filter(Boolean).sort();
}

/** Every observable bit of working-tree state that must survive: index, unstaged diff, untracked files. */
function workState(repo) {
  return {
    unstaged: repo.git(['diff']),
    untracked: repo.git(['ls-files', '--others', '--exclude-standard']),
  };
}

describe('independent commits from a shared index', () => {
  it('1. three directories changed and staged: commits only one, the rest stays staged', async () => {
    const repo = makeRepo();
    repo.write('frontend/app.js', 'app 2\n');
    repo.write('backend/server.js', 'server 2\n');
    repo.write('infrastructure/main.tf', 'resource 2\n');
    repo.git(['add', 'frontend', 'backend', 'infrastructure']);

    const result = await run([...COMMIT, '--area', 'backend'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Committing 1 of 3 staged files; the other 2 stay staged');
    expect(lastCommitFiles(repo)).toEqual(['backend/server.js']);
    expect(repo.lastMessage()).toBe('feat(backend): change');
    expect(repo.git(['show', '--stat', '--format=', 'HEAD'])).toMatch(/backend\/server\.js +\| 2 \+-\n 1 file changed/);
    expect(repo.staged()).toEqual(['M\tfrontend/app.js', 'M\tinfrastructure/main.tf']);
  });

  it('2. stage A, later stage B: "git commit" offers only B, and A is committed separately later', async () => {
    const repo = makeRepo();
    repo.write('frontend/app.js', 'app 2\n');
    repo.write('infrastructure/main.tf', 'resource 2\n');
    expect((await run(['add', '.', '--area', 'frontend', '--yes'], { cwd: repo.dir })).code).toBe(0);
    const later = await run(['add', '.', '--area', 'infrastructure', '--yes'], { cwd: repo.dir });
    expect(later.output).toContain('"git commit" will ask whether to commit only "infrastructure"');

    const ui = scriptedUi({
      reviewInconsistencies: 'only-last',
      selectCommitType: 'feat',
      inputDescription: 'add bucket',
      confirmCommit: 'yes',
    });
    const first = await run(['commit'], { cwd: repo.dir, ui });

    expect(first.code, first.output).toBe(0);
    const offered = ui.called('reviewInconsistencies')[0].options;
    expect(offered).toMatchObject({ selectedArea: 'infrastructure', outside: ['frontend/app.js'], lastCount: 1 });
    expect(lastCommitFiles(repo)).toEqual(['infrastructure/main.tf']);
    expect(repo.lastMessage()).toBe('feat(infra): add bucket');
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);

    const second = await run(COMMIT, { cwd: repo.dir });
    expect(second.code).toBe(0);
    expect(lastCommitFiles(repo)).toEqual(['frontend/app.js']);
    expect(repo.lastMessage()).toBe('feat(frontend): change');
    expect(repo.staged()).toEqual([]);
  });

  it('3. commits one file without the other staged files of the same directory (spaces in names)', async () => {
    const repo = makeRepo();
    repo.write('docs/guide.md', '# Guide 2\n');
    repo.write('docs/my notes.md', 'notes 2\n');
    repo.git(['add', 'docs']);

    const result = await run([...COMMIT, '--path', 'docs/my notes.md'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    expect(lastCommitFiles(repo)).toEqual(['docs/my notes.md']);
    expect(repo.staged()).toEqual(['M\tdocs/guide.md']);
  });

  it('4. commits only the staged hunks of a file; its unstaged hunks stay in the working tree', async () => {
    const repo = makeRepo();
    const lines = FILES['big.txt'].split('\n');
    lines[1] = 'line 2 CHANGED';
    lines[27] = 'line 28 CHANGED';
    repo.write('big.txt', lines.join('\n'));
    // Stage only the first hunk with Git's own patch mode ("y" then "n").
    spawnSync('git', ['add', '-p', 'big.txt'], { cwd: repo.dir, input: 'y\nn\n' });
    repo.write('config.yaml', 'a: 2\n');
    repo.git(['add', 'config.yaml']);

    const result = await run([...COMMIT, '--no-scope', '--path', 'big.txt'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    const committed = repo.git(['diff', 'HEAD^', 'HEAD']);
    expect(committed).toContain('+line 2 CHANGED');
    expect(committed).not.toContain('line 28 CHANGED');
    expect(repo.git(['diff'])).toContain('+line 28 CHANGED'); // still unstaged
    expect(repo.staged()).toEqual(['M\tconfig.yaml']);
  });

  it('5. combines several directories on purpose: --area and --path together', async () => {
    const repo = makeRepo();
    repo.write('docker/Dockerfile', 'FROM node:26\n');
    repo.write('.github/workflows/ci.yml', 'on: [push]\n');
    repo.write('config.yaml', 'a: 2\n');
    repo.write('frontend/app.js', 'app 2\n');
    repo.git(['add', '-A']);

    const result = await run(
      ['commit', '--type', 'build', '--scope', 'release', '--message', 'pipeline', '--yes', '--area', 'docker', '--path', '.github', '--path', 'config.yaml'],
      { cwd: repo.dir },
    );

    expect(result.code, result.output).toBe(0);
    expect(lastCommitFiles(repo)).toEqual(['.github/workflows/ci.yml', 'config.yaml', 'docker/Dockerfile']);
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
  });

  it('6 + 7. keeps pre-existing staged, partially staged, unstaged and untracked changes exactly as they were', async () => {
    const repo = makeRepo();
    repo.write('docs/guide.md', '# staged earlier\n');
    repo.git(['add', 'docs/guide.md']);
    repo.write('frontend/app.js', 'staged part\n');
    repo.git(['add', 'frontend/app.js']);
    repo.write('frontend/app.js', 'staged part + unstaged part\n'); // partially staged
    repo.write('frontend/styles.css', 'unstaged only\n');
    repo.write('scratch/new file.txt', 'untracked\n');
    repo.write('backend/server.js', 'server 2\n');
    repo.git(['add', 'backend/server.js']);
    const indexBefore = repo.git(['ls-files', '--stage']);
    const before = workState(repo);

    const result = await run([...COMMIT, '--area', 'backend'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    expect(lastCommitFiles(repo)).toEqual(['backend/server.js']);
    // The real index is untouched: every entry (blob ids included) is what it was.
    expect(repo.git(['ls-files', '--stage'])).toBe(indexBefore);
    expect(repo.staged()).toEqual(['M\tdocs/guide.md', 'M\tfrontend/app.js']);
    expect(workState(repo)).toEqual(before);
    expect(repo.read('frontend/app.js')).toBe('staged part + unstaged part\n');
  });

  it('8. git show --stat and git diff HEAD^ HEAD show exactly the selected change', async () => {
    const repo = makeRepo();
    repo.write('infrastructure/main.tf', 'resource 2\n');
    repo.write('docker/Dockerfile', 'FROM node:26\n');
    repo.git(['add', 'infrastructure', 'docker']);

    await run([...COMMIT, '--path', 'infrastructure/main.tf'], { cwd: repo.dir });

    expect(repo.git(['show', '--stat', '--format=%s', 'HEAD'])).toBe(
      'feat(infra): change\n\n infrastructure/main.tf | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)',
    );
    expect(repo.git(['diff', 'HEAD^', 'HEAD'])).toMatch(
      /^diff --git a\/infrastructure\/main\.tf b\/infrastructure\/main\.tf\nindex [0-9a-f]+\.\.[0-9a-f]+ 100644\n--- a\/infrastructure\/main\.tf\n\+\+\+ b\/infrastructure\/main\.tf\n@@ -1 \+1 @@\n-resource 1\n\+resource 2$/,
    );
  });
});

describe('selective commit edge cases', () => {
  it('commits a rename as a whole when either of its paths is selected', async () => {
    const repo = makeRepo();
    repo.git(['mv', 'docs/guide.md', 'docs/manual.md']);
    repo.write('backend/server.js', 'server 2\n');
    repo.git(['add', 'backend']);

    const result = await run([...COMMIT, '--path', 'docs/manual.md'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    expect(repo.git(['show', '--name-status', '-M', '--format=', 'HEAD'])).toBe('R100\tdocs/guide.md\tdocs/manual.md');
    expect(repo.staged()).toEqual(['M\tbackend/server.js']);
  });

  it('commits a staged deletion, and works for the very first commit of a repository', async () => {
    const repo = createRepo({ files: FILES, config: AREAS, commit: false });
    repo.git(['add', 'frontend', 'backend']);

    const first = await run([...COMMIT, '--area', 'frontend'], { cwd: repo.dir });
    expect(first.code, first.output).toBe(0);
    expect(repo.git(['show', '--name-only', '--format=', 'HEAD']).split('\n').sort()).toEqual([
      'frontend/app.js',
      'frontend/styles.css',
    ]);
    expect(repo.staged()).toEqual(['A\tbackend/server.js']);

    repo.git(['rm', '-q', '--cached', 'frontend/styles.css']);
    const second = await run([...COMMIT, '--path', 'frontend'], { cwd: repo.dir });
    expect(second.code, second.output).toBe(0);
    expect(repo.git(['show', '--name-status', '--format=', 'HEAD'])).toBe('D\tfrontend/styles.css');
    expect(repo.staged()).toEqual(['A\tbackend/server.js']);
  });

  it('runs hooks; when a hook changes the index, the real index follows the commit', async () => {
    const repo = makeRepo();
    const hook = path.join(repo.dir, '.git/hooks/pre-commit');
    // A formatter-like hook: rewrites a staged file and re-adds it.
    writeFileSync(hook, '#!/bin/sh\nprintf "server formatted\\n" > backend/server.js\ngit add backend/server.js\n');
    chmodSync(hook, 0o755);
    repo.write('backend/server.js', 'server 2\n');
    repo.write('frontend/app.js', 'app 2\n');
    repo.git(['add', 'backend', 'frontend']);

    const result = await run([...COMMIT, '--area', 'backend'], { cwd: repo.dir });

    expect(result.code, result.output).toBe(0);
    expect(repo.git(['show', 'HEAD:backend/server.js'])).toBe('server formatted');
    expect(result.output).toContain('A hook changed 1 index entry');
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']); // no phantom "undo" of the hook's change
  });

  it('a rejecting hook leaves the index and HEAD exactly as they were', async () => {
    const repo = makeRepo();
    const hook = path.join(repo.dir, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    repo.write('backend/server.js', 'server 2\n');
    repo.write('frontend/app.js', 'app 2\n');
    repo.git(['add', 'backend', 'frontend']);
    const head = repo.head();
    const index = repo.index();

    const result = await run([...COMMIT, '--area', 'backend'], { cwd: repo.dir });

    expect(result.code).not.toBe(0);
    expect(repo.head()).toBe(head);
    expect(repo.index()).toBe(index);
  });

  it('lets the user pick files to commit interactively', async () => {
    const repo = makeRepo();
    repo.write('frontend/app.js', 'app 2\n');
    repo.write('frontend/styles.css', 'body { x }\n');
    repo.write('docker/Dockerfile', 'FROM node:26\n');
    repo.git(['add', 'frontend', 'docker']);

    const ui = scriptedUi({
      reviewInconsistencies: 'choose',
      selectCommitFiles: () => ['frontend/styles.css', 'docker/Dockerfile'],
      selectScope: null,
      selectCommitType: 'style',
      inputDescription: 'tidy',
      confirmCommit: 'yes',
    });
    const result = await run(['commit'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    expect(lastCommitFiles(repo)).toEqual(['docker/Dockerfile', 'frontend/styles.css']);
    expect(repo.staged()).toEqual(['M\tfrontend/app.js']);
  });

  it('asks instead of guessing without a terminal, and rejects selections that match nothing', async () => {
    const repo = makeRepo();
    repo.write('frontend/app.js', 'app 2\n');
    repo.write('backend/server.js', 'server 2\n');
    repo.git(['add', 'frontend', 'backend']);
    const index = repo.index();

    const { createNonInteractiveUi } = await import('../../src/prompts/index.js');
    const { createMemoryLogger } = await import('../../src/utils/logger.js');
    const logger = createMemoryLogger();
    const noTerminal = await run(['commit', '--type', 'feat', '--message', 'x'], {
      cwd: repo.dir,
      ui: createNonInteractiveUi(logger),
    });
    const nothing = await run([...COMMIT, '--path', 'docs'], { cwd: repo.dir });
    const unknown = await run([...COMMIT, '--area', 'nope'], { cwd: repo.dir });
    const outside = await run([...COMMIT, '--path', '/etc'], { cwd: repo.dir });

    expect(noTerminal.code).toBe(2);
    expect(noTerminal.output).toContain('--area <name> / --path <path>');
    expect(nothing.output).toContain('No staged changes match');
    expect(unknown.output).toContain('Unknown project area "nope"');
    expect(outside.output).toContain('outside the repository');
    expect(repo.index()).toBe(index);
    expect(repo.git(['rev-list', '--count', 'HEAD'])).toBe('1');
  });

  it('accepts paths relative to the current directory', async () => {
    const repo = makeRepo();
    repo.write('frontend/app.js', 'app 2\n');
    repo.write('frontend/styles.css', 'body { x }\n');
    repo.git(['add', 'frontend']);

    const result = await run([...COMMIT, '--path', 'app.js'], { cwd: path.join(repo.dir, 'frontend') });

    expect(result.code, result.output).toBe(0);
    expect(lastCommitFiles(repo)).toEqual(['frontend/app.js']);
  });

  it('leaves no temporary index or other files in the repository', async () => {
    const repo = makeRepo();
    repo.write('frontend/app.js', 'app 2\n');
    repo.write('backend/server.js', 'server 2\n');
    repo.git(['add', 'frontend', 'backend']);
    const gitFiles = new Set(readdirSync(path.join(repo.dir, '.git')));

    await run([...COMMIT, '--area', 'frontend'], { cwd: repo.dir });

    const added = readdirSync(path.join(repo.dir, '.git')).filter((name) => !gitFiles.has(name));
    expect(added.filter((name) => !['COMMIT_EDITMSG', 'ORIG_HEAD', 'logs'].includes(name))).toEqual([]);
    expect(repo.git(['status', '--porcelain', '--untracked-files=all'])).toBe('M  backend/server.js');
  });
});

describe('independent staging of any directory, file or area combination', () => {
  it('stages several areas, chosen paths, and never anything else', async () => {
    const repo = makeRepo();
    for (const file of ['frontend/app.js', 'backend/server.js', 'docker/Dockerfile', 'docs/my notes.md', 'config.yaml']) {
      repo.write(file, 'changed\n');
    }
    repo.write('infrastructure/new.tf', 'new\n');

    const areas = await run(['add', '.', '--area', 'docker', '--area', 'infrastructure', '--yes'], { cwd: repo.dir });
    expect(areas.code, areas.output).toBe(0);
    expect(repo.staged()).toEqual(['A\tinfrastructure/new.tf', 'M\tdocker/Dockerfile']);

    const paths = await run(['add', '.', '--path', 'docs/my notes.md', '--path', 'config.yaml', '--yes'], { cwd: repo.dir });
    expect(paths.code, paths.output).toBe(0);
    expect(repo.staged()).toEqual([
      'A\tinfrastructure/new.tf',
      'M\tconfig.yaml',
      'M\tdocker/Dockerfile',
      'M\tdocs/my notes.md',
    ]);
    expect(repo.git(['diff', '--name-only']).split('\n').sort()).toEqual(['backend/server.js', 'frontend/app.js']);

    // The latest selection is remembered: commit offers exactly those two files.
    const ui = scriptedUi({ reviewInconsistencies: 'only-last', selectScope: null, selectCommitType: 'docs', inputDescription: 'x', confirmCommit: 'yes' });
    await run(['commit'], { cwd: repo.dir, ui });
    expect(ui.called('reviewInconsistencies')[0].options.selectedArea).toBe('docs/my notes.md + config.yaml');
    expect(lastCommitFiles(repo)).toEqual(['config.yaml', 'docs/my notes.md']);
  });

  it('stages files picked from the menu, including the rest of a partially staged file only when picked', async () => {
    const repo = makeRepo();
    repo.write('frontend/app.js', 'one\n');
    repo.git(['add', 'frontend/app.js']);
    repo.write('frontend/app.js', 'one two\n');
    repo.write('backend/server.js', 'server 2\n');
    repo.write('docker/Dockerfile', 'FROM node:26\n');

    const ui = scriptedUi({ selectArea: 'files', selectFiles: () => ['backend/server.js'], confirmStaging: true });
    const result = await run(['add', '.'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    expect(repo.staged()).toEqual(['M\tbackend/server.js', 'M\tfrontend/app.js']);
    expect(repo.git(['diff', '--name-only']).split('\n').sort()).toEqual(['docker/Dockerfile', 'frontend/app.js']);
    expect(repo.git(['show', ':frontend/app.js'])).toBe('one'); // partially staged file untouched
  });

  it('stages several areas picked from the menu', async () => {
    const repo = makeRepo();
    for (const file of ['frontend/app.js', 'backend/server.js', 'docker/Dockerfile']) repo.write(file, 'changed\n');

    const ui = scriptedUi({ selectArea: 'several', selectAreas: () => ['frontend', 'docker'], confirmStaging: true });
    const result = await run(['add', '.'], { cwd: repo.dir, ui });

    expect(result.code, result.output).toBe(0);
    expect(repo.staged()).toEqual(['M\tdocker/Dockerfile', 'M\tfrontend/app.js']);
  });
});

const python =
  spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0 ? 'python3' : null;

describe.skipIf(!python)('hunk staging from the menu, typed into a real terminal', () => {
  it('"Choose changes (hunks)…" runs git add --patch on the chosen file only', () => {
    const repo = makeRepo();
    const lines = FILES['big.txt'].split('\n');
    lines[1] = 'line 2 CHANGED';
    lines[27] = 'line 28 CHANGED';
    repo.write('big.txt', lines.join('\n'));
    repo.write('backend/server.js', 'server 2\n');

    const stepsFile = path.join(tempDir('gw-pty-'), 'steps.json');
    const DOWN = '\u001b[B';
    // Menu: 7 areas, all, (separator), several, files, hunks. The cursor starts on the
    // first area with changes ("backend", 2nd entry), so "hunks" is 9 entries further.
    writeFileSync(
      stepsFile,
      JSON.stringify([
        ['Select project area', DOWN.repeat(9) + '\r'],
        ['Files to choose hunks from', DOWN + ' \r'], // backend/server.js, ❯ big.txt
        ['Stage this hunk', 'y\r'],
        ['Stage this hunk', 'n\r'],
      ]),
    );
    const cli = path.join(PACKAGE_ROOT, 'bin', 'git-workflow.js');
    const result = spawnSync(python, [path.join(FIXTURES, 'pty-driver.py'), stepsFile, '--', process.execPath, cli, 'add', '.'], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, TERM: 'xterm-256color', COLUMNS: '100', LINES: '40' },
      timeout: 60_000,
    });

    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain('Staged the chosen hunks of 1 file(s).');
    expect(repo.git(['diff', '--cached'])).toContain('+line 2 CHANGED');
    expect(repo.git(['diff', '--cached'])).not.toContain('line 28');
    expect(repo.git(['diff', '--name-only']).split('\n').sort()).toEqual(['backend/server.js', 'big.txt']);
  });
});
