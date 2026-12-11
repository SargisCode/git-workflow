import { createHash } from 'node:crypto';
import { GitError } from '../utils/errors.js';
import { parseNameStatus, parseStatusV2, splitNul } from './status.js';

/**
 * Git's index (the staging area) of one working tree, and the working-tree status
 * relative to it.
 */
export class GitIndex {
  #git;

  /** @param {import('./git-client.js').GitClient} git client bound to the repository root */
  constructor(git) {
    this.#git = git;
  }

  /**
   * Working tree status for the given pathspecs.
   * @param {string[]} [pathspecs] Pathspecs (with magic) resolved from the repository root.
   * @returns {Promise<import('./status.js').StatusEntry[]>}
   */
  async status(pathspecs = []) {
    const stdout = await this.#git.output(
      ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored=no', '--', ...pathspecs],
      { encoding: 'buffer' },
    );
    return parseStatusV2(stdout);
  }

  /**
   * Stage exactly the given paths, and nothing else.
   *
   * The list is passed to Git through stdin as NUL-separated literal pathspecs, so names
   * with spaces, quotes, newlines, glob characters or a leading ":" are handled verbatim
   * and the command line never grows past system limits. Deleted paths are staged as
   * deletions; existing staged changes elsewhere are left untouched.
   *
   * @param {{ path: import('./status.js').GitPath }[]} entries
   */
  async stage(entries) {
    if (entries.length === 0) return;
    const input = Buffer.concat(entries.flatMap((entry) => [entry.path.raw, Buffer.from([0])]));
    const args = ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'];
    const result = await this.#git.run(args, { input });
    if (result.code === 0) return;
    const stderr = result.stderr.trim();
    let hint;
    if (/index\.lock/.test(stderr)) {
      hint = 'Another Git process is using this repository. Wait for it to finish; remove .git/index.lock only if no Git process is running.';
    } else if (/did not match any files/.test(stderr)) {
      hint = 'Files changed while the preview was shown. Run "git add ." again to refresh the list.';
    }
    throw new GitError(`Staging failed; the index was not changed. ${stderr}`, { args, code: result.code, stderr, hint });
  }

  /** True when the index differs from HEAD (or from the empty tree before the first commit). */
  async hasStagedChanges() {
    return this.#quiet(['diff', '--cached', '--quiet', '--ignore-submodules=none'], { differs: true });
  }

  /** True when the staged changes consist only of whitespace / blank-line edits. */
  async stagedChangesAreWhitespaceOnly() {
    return this.#quiet(['diff', '--cached', '--quiet', '--ignore-all-space', '--ignore-blank-lines'], { differs: false });
  }

  /**
   * Staged files, optionally limited to pathspecs.
   * @param {string[]} [pathspecs]
   */
  async stagedFiles(pathspecs = []) {
    const stdout = await this.#git.output(['diff', '--cached', '--name-status', '-z', '-M', '--', ...pathspecs], {
      encoding: 'buffer',
    });
    return parseNameStatus(stdout);
  }

  /**
   * Paths with unresolved merge conflicts.
   * @param {string[]} [pathspecs]
   */
  async unmergedPaths(pathspecs = []) {
    const stdout = await this.#git.output(['diff', '--name-only', '--diff-filter=U', '-z', '--', ...pathspecs], {
      encoding: 'buffer',
    });
    return [...new Set(stdout.toString('utf8').split('\0').filter(Boolean))];
  }

  /**
   * Line counts per staged file (`git diff --cached --numstat -z -M`). Binary files report
   * `binary: true` and no line counts.
   * @returns {Promise<Map<string, { added: number | null, deleted: number | null, binary: boolean }>>}
   */
  async stagedNumstat() {
    const stdout = await this.#git.output(['diff', '--cached', '--numstat', '-z', '-M'], { encoding: 'buffer' });
    const fields = splitNul(stdout);
    const stats = new Map();
    for (let i = 0; i < fields.length; i += 1) {
      const [added, deleted, inlinePath = ''] = fields[i].toString('utf8').split('\t');
      let file = inlinePath;
      if (inlinePath === '') {
        // Rename/copy: "added\tdeleted\t" NUL old NUL new
        file = fields[i + 2]?.toString('utf8') ?? '';
        i += 2;
      }
      const binary = added === '-' && deleted === '-';
      stats.set(file, { added: binary ? null : Number(added), deleted: binary ? null : Number(deleted), binary });
    }
    return stats;
  }

  /**
   * Fingerprint of everything staged: modes, blob ids and paths of the index entries that
   * differ from HEAD. Read-only (no objects are written). Used to make sure the commit
   * contains exactly what was previewed.
   */
  async fingerprint() {
    const raw = await this.#git.output(
      ['diff', '--cached', '--raw', '-z', '--no-renames', '--full-index', '--ignore-submodules=none'],
      { encoding: 'buffer' },
    );
    return createHash('sha256').update(raw).digest('hex');
  }

  /** Run a `--quiet` diff: exit 0 = no difference, 1 = difference. */
  async #quiet(args, { differs }) {
    const result = await this.#git.run(args);
    if (result.code === 0) return !differs;
    if (result.code === 1) return differs;
    throw new GitError(`Could not inspect staged changes: ${result.stderr.trim()}`, { code: result.code });
  }
}
