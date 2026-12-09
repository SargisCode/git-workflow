import { GitError } from '../utils/errors.js';
import { parseNameStatus } from './status.js';

/**
 * Stage exactly the given paths, and nothing else.
 *
 * The list is passed to Git through stdin as NUL-separated literal pathspecs, so names
 * with spaces, quotes, newlines, glob characters or a leading ":" are handled verbatim
 * and the command line never grows past system limits. Deleted paths are staged as
 * deletions; existing staged changes elsewhere are left untouched.
 *
 * @param {import('./repository.js').Repository} repo
 * @param {{ path: import('./status.js').GitPath }[]} entries
 */
export async function stagePaths(repo, entries) {
  if (entries.length === 0) return;
  const input = Buffer.concat(entries.flatMap((entry) => [entry.path.raw, Buffer.from([0])]));
  const args = ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'];
  const result = await repo.git.run(args, { input });
  if (result.code !== 0) {
    const stderr = result.stderr.trim();
    const hint = /index\.lock/.test(stderr)
      ? 'Another Git process is using this repository. Wait for it to finish; remove .git/index.lock only if no Git process is running.'
      : /did not match any files/.test(stderr)
        ? 'Files changed while the preview was shown. Run "git add ." again to refresh the list.'
        : undefined;
    throw new GitError(`Staging failed; the index was not changed. ${stderr}`, {
      args,
      code: result.code,
      stderr,
      hint,
    });
  }
}

/**
 * True when the index differs from HEAD (or from the empty tree before the first commit).
 * @param {import('./repository.js').Repository} repo
 */
export async function hasStagedChanges(repo) {
  const result = await repo.git.run(['diff', '--cached', '--quiet', '--ignore-submodules=none']);
  if (result.code === 0) return false;
  if (result.code === 1) return true;
  throw new GitError(`Could not inspect staged changes: ${result.stderr.trim()}`, {
    code: result.code,
  });
}

/**
 * Staged files, optionally limited to pathspecs.
 * @param {import('./repository.js').Repository} repo
 * @param {string[]} [pathspecs]
 */
export async function getStagedFiles(repo, pathspecs = []) {
  const stdout = await repo.git.output(
    ['diff', '--cached', '--name-status', '-z', '-M', '--', ...pathspecs],
    {
      encoding: 'buffer',
    },
  );
  return parseNameStatus(stdout);
}

/**
 * Paths with unresolved merge conflicts.
 * @param {import('./repository.js').Repository} repo
 * @param {string[]} [pathspecs]
 */
export async function getUnmergedPaths(repo, pathspecs = []) {
  const stdout = await repo.git.output(
    ['diff', '--name-only', '--diff-filter=U', '-z', '--', ...pathspecs],
    {
      encoding: 'buffer',
    },
  );
  return stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .filter((value, index, all) => all.indexOf(value) === index);
}
