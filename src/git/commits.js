import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowError } from '../utils/errors.js';
import { IndexEntries } from './index-entries.js';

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

/** `git commit -m <paragraph>...`: each paragraph is its own argument, never a shell string. */
const commitArgs = (paragraphs) => ['commit', ...paragraphs.flatMap((paragraph) => ['-m', paragraph])];

/**
 * Creating commits in one repository. Hooks always run (--no-verify is never used), and
 * `-a` / `--allow-empty` are never added: unstaged changes are not included and an empty
 * commit is refused by Git itself.
 */
export class CommitService {
  #repo;

  /** @param {import('./repository.js').Repository} repo */
  constructor(repo) {
    this.#repo = repo;
  }

  /**
   * Create a commit from the current index.
   * @param {string[]} paragraphs Header first, then optional body and footer paragraphs.
   */
  create(paragraphs) {
    return this.#repo.git.interactive(commitArgs(paragraphs));
  }

  /**
   * Hand the command to native Git with the terminal attached (used for merge commits,
   * where Git has prepared the message itself).
   * @param {string[]} args
   */
  runNative(args) {
    return this.#repo.git.interactive(args);
  }

  /** Short id and subject of HEAD, or null. */
  async last() {
    const result = await this.#repo.git.run(['log', '-1', '--format=%h%x00%s']);
    if (result.code !== 0) return null;
    const [sha, subject] = result.stdout.trim().split('\0');
    return { sha, subject };
  }

  /**
   * Explains why Git cannot create a commit with the configured identity, or null. Uses
   * `git var`, which applies the same rules as `git commit` (config, environment).
   */
  async identityProblem() {
    for (const variable of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
      const result = await this.#repo.git.run(['var', variable]);
      if (result.code !== 0) {
        return result.stderr.trim().split('\n').filter(Boolean).pop() || `${variable} is not set`;
      }
    }
    return null;
  }

  /**
   * Commit signing that Git will apply on its own (commit.gpgsign), for display only.
   * @returns {Promise<string | null>} e.g. "openpgp", "ssh", "x509", or null when off.
   */
  async signingFormat() {
    if ((await this.#repo.configValue('commit.gpgsign'))?.toLowerCase() !== 'true') return null;
    return (await this.#repo.configValue('gpg.format')) ?? 'openpgp';
  }

  /**
   * Commit only some of the staged changes; everything else stays staged.
   *
   * Git has one index per working tree, and `git commit` records all of it. To commit a
   * subset, the technique Git itself uses for `git commit --only` is applied: a temporary
   * index is built from HEAD plus the selected entries of the real index, and a normal
   * `git commit` runs with GIT_INDEX_FILE pointing at it. Consequences:
   *
   *   - The selected files are committed exactly as they are STAGED (not as they are in
   *     the working tree), so partially staged files and hunks chosen with `git add -p`
   *     keep their meaning. Unstaged changes are never included.
   *   - The real index is not modified. Files that were not selected remain staged; the
   *     selected ones simply match the new HEAD afterwards.
   *   - Hooks (pre-commit, commit-msg, ...) and signing run as for any commit.
   *   - If a hook modifies the index (e.g. a formatter re-adding files), those changes are
   *     committed, and the same entries are copied into the real index so it does not
   *     appear to undo them. Real index entries the user changed meanwhile are left alone.
   *
   * The temporary index lives in the system temp directory, never in the repository, and
   * is removed afterwards.
   *
   * @param {{ path: { raw: Buffer }, originalPath?: { raw: Buffer }, status?: string }[]} files
   *   Staged entries (from GitIndex#stagedFiles) to commit.
   * @param {string[]} paragraphs Commit message paragraphs.
   * @param {{ head: string | null }} options
   * @returns {Promise<{ code: number, stderr: string, synced: number }>}
   */
  async commitSelected(files, paragraphs, { head }) {
    const selected = new Set(files.flatMap(touchedPaths));
    const directory = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-index-'));
    const temp = this.#repo.git.withEnv({ GIT_INDEX_FILE: path.join(directory, 'index') });
    const tempEntries = new IndexEntries(temp);
    const realEntries = new IndexEntries(this.#repo.git);
    try {
      await temp.check(head ? ['read-tree', head] : ['read-tree', '--empty']);
      const real = await realEntries.list();
      const chosen = new Map();
      for (const file of selected) {
        const entry = real.get(file);
        if (entry && !entry.endsWith(' 0')) {
          throw new WorkflowError(`${file} has unresolved conflicts; it cannot be committed.`);
        }
        chosen.set(file, entry ?? null);
      }
      await tempEntries.write(chosen);

      const nothing = await temp.run(['diff', '--cached', '--quiet', '--ignore-submodules=none']);
      if (nothing.code === 0) {
        throw new WorkflowError('The selected files have no staged changes; nothing was committed.');
      }

      const before = await tempEntries.list();
      const result = await temp.interactive(commitArgs(paragraphs));
      if (result.code !== 0) return { code: result.code, stderr: result.stderr, synced: 0 };

      // A hook may have changed the temporary index; mirror those changes into the real
      // index for entries the user has not touched in the meantime.
      const after = await tempEntries.list();
      const current = await realEntries.list();
      const sync = new Map();
      for (const file of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(file) === after.get(file)) continue;
        if (current.get(file) !== real.get(file)) continue;
        sync.set(file, after.get(file) ?? null);
      }
      if (sync.size) await realEntries.write(sync);
      return { code: 0, stderr: result.stderr, synced: sync.size };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
