import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { unquotePath } from '../../src/git/inspect.js';
import { Repository } from '../../src/git/repository.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const OLD = 'docs ñ/first [draft].txt';
const NEW = 'notes é/final copy (1).txt';

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

function commit(repo, message, author) {
  repo.git(['add', '-A']);
  repo.git(['commit', '-q', '-m', message, `--author=${author}`]);
  return repo.git(['rev-parse', 'HEAD']);
}

function renamedFile() {
  const repo = createRepo();
  repo.write(OLD, 'one\ntwo\nthree\nfour\nfive\nsix\n');
  const added = commit(repo, 'docs: add draft', 'Ana <ana@example.com>');
  repo.write(NEW, 'one\ntwo\nthree\nfour\nfive\nsix\n');
  repo.git(['rm', '-q', '--', OLD]);
  const moved = commit(repo, 'docs: rename draft', 'Ben <ben@example.com>');
  repo.write(NEW, 'one\nTWO\nthree\nfour\nfive\nsix\nseven\n');
  const edited = commit(repo, 'docs: edit final', 'Cy <cy@example.com>');
  repo.write('backend/other.js', 'export const other = 1;\n');
  commit(repo, 'chore: unrelated', 'Dee <dee@example.com>');
  return { repo, added, moved, edited };
}

describe('file history', () => {
  it('lists the commits that touched a file and follows renames', async () => {
    const { repo, added, moved, edited } = renamedFile();
    const workspace = await workspaceFor(repo);
    const log = await workspace.fileLog({ path: NEW });
    expect(log.commits.map((entry) => entry.sha)).toEqual([edited, moved, added]);
    expect(log.commits.map((entry) => entry.status)).toEqual(['M', 'R', 'A']);
    expect(log.commits[1]).toMatchObject({ path: NEW, original: OLD, author: 'Ben' });
    expect(log.commits[2]).toMatchObject({ path: OLD, original: null });
    expect(log.more).toBe(false);

    const page = await workspace.fileLog({ path: NEW, limit: 1, skip: 1 });
    expect(page.commits.map((entry) => entry.sha)).toEqual([moved]);
    expect(page.more).toBe(true);

    const renameDiff = await workspace.fileDiff({ sha: moved, path: NEW, original: OLD });
    expect(renameDiff.text).toContain('rename from');
    expect(renameDiff.text).not.toContain('+one');
    const editDiff = await workspace.fileDiff({ sha: edited, path: NEW });
    expect(editDiff.text).toContain('+TWO');
    const firstDiff = await workspace.fileDiff({ sha: added, path: OLD });
    expect(firstDiff.text).toContain('+one');
  });

  it('treats paths literally and refuses bad input', async () => {
    const { repo } = renamedFile();
    const workspace = await workspaceFor(repo);
    expect((await workspace.fileLog({ path: 'notes é/*.txt' })).commits).toEqual([]);
    await expect(workspace.fileLog({ path: '' })).rejects.toThrow(/Choose a file/);
    await expect(workspace.fileLog({ path: NEW, ref: '--all' })).rejects.toThrow(/branch, tag or commit/);
    await expect(workspace.fileLog({ path: NEW, ref: 'no-such-branch' })).rejects.toThrow(/not a branch/);
    await expect(workspace.fileDiff({ sha: 'HEAD', path: NEW })).rejects.toThrow(/Choose a commit/);
  });
});

describe('blame', () => {
  it('shows who last changed each line, following the rename', async () => {
    const { repo, added, edited } = renamedFile();
    const workspace = await workspaceFor(repo);
    const blame = await workspace.blame({ path: NEW, rev: 'HEAD' });
    expect(blame.lines.map((line) => line.text)).toEqual(['one', 'TWO', 'three', 'four', 'five', 'six', 'seven']);
    expect(blame.lines.map((line) => line.sha)).toEqual([added, edited, added, added, added, added, edited]);
    expect(blame.commits[added]).toMatchObject({ author: 'Ana', email: 'ana@example.com', summary: 'docs: add draft', path: OLD });
    expect(blame.commits[edited]).toMatchObject({ author: 'Cy', path: NEW });
    expect(blame.truncated).toBe(false);

    const older = await workspace.blame({ path: OLD, rev: added });
    expect(older.lines).toHaveLength(6);
    expect(new Set(older.lines.map((line) => line.sha))).toEqual(new Set([added]));
  });

  it('blames the working tree with uncommitted lines marked', async () => {
    const { repo, added } = renamedFile();
    repo.write(NEW, 'zero\none\nTWO\nthree\nfour\nfive\nsix\nseven\n');
    const workspace = await workspaceFor(repo);
    const blame = await workspace.blame({ path: NEW });
    const first = blame.commits[blame.lines[0].sha];
    expect(first.uncommitted).toBe(true);
    expect(blame.lines[1].sha).toBe(added);
  });

  it('ignores whitespace-only changes when asked', async () => {
    const { repo, added } = renamedFile();
    repo.write(NEW, 'one\nTWO\n  three\nfour\nfive\nsix\nseven\n');
    commit(repo, 'style: indent', 'Ed <ed@example.com>');
    const workspace = await workspaceFor(repo);
    const plain = await workspace.blame({ path: NEW, rev: 'HEAD' });
    expect(plain.commits[plain.lines[2].sha].author).toBe('Ed');
    const ignoring = await workspace.blame({ path: NEW, rev: 'HEAD', ignoreWhitespace: true, detectMoves: true });
    expect(ignoring.lines[2].sha).toBe(added);
  });

  it('refuses untracked, missing and binary files', async () => {
    const { repo, added } = renamedFile();
    repo.write('scratch.txt', 'x\n');
    repo.write('image.bin', Buffer.from([0, 1, 2, 0, 3]));
    const workspace = await workspaceFor(repo);
    await expect(workspace.blame({ path: 'scratch.txt' })).rejects.toThrow(/not tracked/);
    await expect(workspace.blame({ path: NEW, rev: added })).rejects.toThrow(/does not exist/);
    commit(repo, 'add binary', 'Ana <ana@example.com>');
    await expect(workspace.blame({ path: 'image.bin', rev: 'HEAD' })).rejects.toThrow(/binary/);
  });

  it('unquotes paths that Git quotes', () => {
    expect(unquotePath('"notes \\303\\251/final \\"copy\\"\\t.txt"')).toBe('notes é/final "copy"\t.txt');
    expect(unquotePath('plain.txt')).toBe('plain.txt');
  });
});

describe('compare', () => {
  function branches() {
    const repo = createRepo();
    const start = repo.git(['rev-parse', 'HEAD']);
    repo.git(['switch', '-q', '-c', 'feature-ñ']);
    repo.write('frontend/app.js', 'export const app = 2;\n');
    repo.write('docs ñ/guide.md', '# Guide\n');
    commit(repo, 'feat: change app', 'Ana <ana@example.com>');
    repo.git(['switch', '-q', '-']);
    repo.write('backend/server.js', 'export const server = 2;\n');
    commit(repo, 'fix: server', 'Ben <ben@example.com>');
    return { repo, start };
  }

  it('compares two branches directly or from where they split', async () => {
    const { repo, start } = branches();
    const main = repo.git(['branch', '--show-current']);
    const workspace = await workspaceFor(repo);
    const direct = await workspace.compare({ from: main, to: 'feature-ñ' });
    expect(direct).toMatchObject({ ahead: 1, behind: 1, mode: 'direct' });
    expect(direct.files.map((file) => file.path).sort()).toEqual(['backend/server.js', 'docs ñ/guide.md', 'frontend/app.js']);

    const since = await workspace.compare({ from: main, to: 'feature-ñ', mode: 'branch' });
    expect(since.base).toBe(start);
    expect(since.files.map((file) => file.path).sort()).toEqual(['docs ñ/guide.md', 'frontend/app.js']);

    const folder = await workspace.compare({ from: main, to: 'feature-ñ', mode: 'branch', path: 'docs ñ/' });
    expect(folder.files).toEqual([{ status: 'A', path: 'docs ñ/guide.md', original: null }]);

    const diff = await workspace.compareDiff({ base: since.base, to: since.to.sha, path: 'frontend/app.js' });
    expect(diff.text).toContain('+export const app = 2;');
  });

  it('refuses unknown refs and options', async () => {
    const { repo } = branches();
    const workspace = await workspaceFor(repo);
    await expect(workspace.compare({ from: 'HEAD', to: 'nope' })).rejects.toThrow(/not a branch/);
    await expect(workspace.compare({ from: '-p', to: 'HEAD' })).rejects.toThrow(/branch, tag or commit/);
    await expect(workspace.compare({ from: 'HEAD', to: 'HEAD', mode: 'weird' })).rejects.toThrow(/how to compare/);
    await expect(workspace.compareDiff({ base: 'HEAD', to: 'HEAD', path: 'x' })).rejects.toThrow(/Choose a commit/);
  });
});
