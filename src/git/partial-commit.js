import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitError, WorkflowError } from '../utils/errors.js';

/**
 * Commit only some of the staged changes; everything else stays staged.
 *
 * Git has one index per working tree, and `git commit` records all of it. To commit a
 * subset, the same technique Git itself uses for `git commit --only` is applied: a
 * temporary index is built from HEAD plus the selected entries of the real index, and a
 * normal `git commit` runs with GIT_INDEX_FILE pointing at it. Consequences:
 *
 *   - The selected files are committed exactly as they are STAGED (not as they are in the
 *     working tree), so partially staged files and hunks chosen with `git add -p` keep
 *     their meaning. Unstaged changes are never included.
 *   - The real index is not modified. Files that were not selected remain staged; the
 *     selected ones simply match the new HEAD afterwards.
 *   - Hooks (pre-commit, commit-msg, ...) and signing run as for any commit.
 *   - If a hook modifies the index (e.g. a formatter re-adding files), those changes are
 *     committed, and the same entries are copied into the real index so it does not
 *     appear to undo them. Real index entries the user changed meanwhile are left alone.
 *
 * The temporary index lives in the system temp directory, never in the repository, and
 * is removed afterwards.
 */

/** Parse `git ls-files --stage -z` output into Map(path(latin1) → "mode oid stage"). */
export function parseStage(buffer) {
  const entries = new Map();
  for (const record of buffer.toString('latin1').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    entries.set(record.slice(tab + 1), record.slice(0, tab));
  }
  return entries;
}

export async function listStage(git) {
  return parseStage(await git.output(['ls-files', '--stage', '-z'], { encoding: 'buffer' }));
}

export async function check(git, args, options) {
  const result = await git.run(args, options);
  if (result.code !== 0) {
    throw new GitError(`git ${args.join(' ')} failed: ${result.stderr.trim()}`, {
      args,
      code: result.code,
      stderr: result.stderr,
    });
  }
  return result;
}

/** Write entries (path → "mode oid stage") into an index; paths mapped to null are removed. */
export async function writeEntries(git, entries) {
  const add = [];
  const remove = [];
  for (const [file, value] of entries) {
    if (value) add.push(Buffer.from(`${value}\t${file}\0`, 'latin1'));
    else remove.push(Buffer.from(`${file}\0`, 'latin1'));
  }
  if (add.length) await check(git, ['update-index', '-z', '--index-info'], { input: Buffer.concat(add) });
  if (remove.length) {
    await check(git, ['update-index', '-z', '--force-remove', '--stdin'], { input: Buffer.concat(remove) });
  }
}

/**
 * Raw (latin1) paths a staged entry touches: the path and, for a rename or copy, the
 * original path, so a rename is never committed as only an addition or only a deletion.
 * @param {{ path: { raw: Buffer }, originalPath?: { raw: Buffer }, status?: string }} file
 */
export function touchedPaths(file) {
  const paths = [file.path.raw.toString('latin1')];
  if (file.originalPath && file.status === 'R') paths.push(file.originalPath.raw.toString('latin1'));
  return paths;
}

/**
 * @param {import('./repository.js').Repository} repo
 * @param {{ path: { raw: Buffer }, originalPath?: { raw: Buffer }, status?: string }[]} files
 *   Staged entries (from getStagedFiles) to commit.
 * @param {string[]} paragraphs Commit message paragraphs.
 * @param {{ head: string | null }} options
 * @returns {Promise<{ code: number, stderr: string, synced: number }>}
 */
export async function commitSelected(repo, files, paragraphs, { head }) {
  const selected = new Set(files.flatMap(touchedPaths));
  const directory = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-index-'));
  const temp = repo.git.withEnv({ GIT_INDEX_FILE: path.join(directory, 'index') });
  try {
    await check(temp, head ? ['read-tree', head] : ['read-tree', '--empty']);
    const real = await listStage(repo.git);
    const chosen = new Map();
    for (const file of selected) {
      const entry = real.get(file);
      if (entry && !entry.endsWith(' 0')) {
        throw new WorkflowError(`${file} has unresolved conflicts; it cannot be committed.`);
      }
      chosen.set(file, entry ?? null);
    }
    await writeEntries(temp, chosen);

    const nothing = await temp.run(['diff', '--cached', '--quiet', '--ignore-submodules=none']);
    if (nothing.code === 0) {
      throw new WorkflowError('The selected files have no staged changes; nothing was committed.');
    }

    const before = await listStage(temp);
    const args = ['commit'];
    for (const paragraph of paragraphs) args.push('-m', paragraph);
    const result = await temp.interactive(args);
    if (result.code !== 0) return { code: result.code, stderr: result.stderr, synced: 0 };

    // A hook may have changed the temporary index; mirror those changes into the real
    // index for entries the user has not touched in the meantime.
    const after = await listStage(temp);
    const current = await listStage(repo.git);
    const sync = new Map();
    for (const file of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(file) === after.get(file)) continue;
      if (current.get(file) !== real.get(file)) continue;
      sync.set(file, after.get(file) ?? null);
    }
    if (sync.size) await writeEntries(repo.git, sync);
    return { code: 0, stderr: result.stderr, synced: sync.size };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
