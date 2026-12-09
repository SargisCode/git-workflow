import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { GitError, NotARepositoryError, WorkflowError } from '../utils/errors.js';

/** Minimum Git version: `--path-format` (2.31) and `--pathspec-from-file` (2.26). */
export const MIN_GIT_VERSION = [2, 31, 0];

/**
 * Parse "git version 2.39.3 (Apple Git-146)" into [2, 39, 3].
 * @param {string} text
 */
export function parseGitVersion(text) {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

export function versionAtLeast(version, minimum) {
  for (let i = 0; i < minimum.length; i += 1) {
    if (version[i] !== minimum[i]) return version[i] > minimum[i];
  }
  return true;
}

function safeRealpath(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * Locate the repository that contains the executor's working directory.
 *
 * @param {ReturnType<import('./executor.js').createGit>} git
 * @returns {Promise<Repository>}
 *
 * @typedef {object} Repository
 * @property {string} root Absolute path of the working tree root.
 * @property {string} gitDir Absolute per-worktree Git directory.
 * @property {string} commonDir Absolute Git directory shared by all worktrees.
 * @property {string} prefix Current directory relative to the root ("" or "dir/sub/").
 * @property {string} id Stable identity of this repository + worktree.
 * @property {ReturnType<import('./executor.js').createGit>} git Executor bound to the root.
 */
export async function openRepository(git) {
  const versionResult = await git.run(['--version']);
  const version = parseGitVersion(versionResult.stdout);
  if (versionResult.code !== 0 || !version) {
    throw new WorkflowError(`Could not determine the Git version (${git.binary} --version).`);
  }
  if (!versionAtLeast(version, MIN_GIT_VERSION)) {
    throw new WorkflowError(
      `Git ${version.join('.')} is too old; ${MIN_GIT_VERSION.join('.')} or newer is required.`,
      {
        hint: 'Upgrade Git (macOS: "brew install git"; Linux: your distribution package manager).',
      },
    );
  }

  const result = await git.run([
    'rev-parse',
    '--path-format=absolute',
    '--is-bare-repository',
    '--is-inside-work-tree',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir',
    '--show-prefix',
  ]);
  if (result.code !== 0) {
    if (/not a git repository/i.test(result.stderr)) throw new NotARepositoryError(git.cwd);
    if (/must be run in a work tree/i.test(result.stderr)) {
      throw new WorkflowError(
        'This command must be run inside a working tree, not inside the .git directory.',
        {
          hint: 'Change to the repository root (cd ..) and try again.',
        },
      );
    }
    throw new GitError(`Could not inspect the repository: ${result.stderr.trim()}`, {
      args: ['rev-parse'],
      code: result.code,
      stderr: result.stderr,
    });
  }

  const [bare, insideWorkTree, root, gitDir, commonDir, prefix = ''] = result.stdout
    .replace(/\n$/, '')
    .split('\n');
  if (bare === 'true' || insideWorkTree !== 'true') {
    throw new WorkflowError('This is a bare repository or not inside a working tree.', {
      hint: 'Run the workflow from a checked-out working tree.',
    });
  }

  const realRoot = safeRealpath(root);
  const realCommon = safeRealpath(commonDir);
  const id = createHash('sha256').update(`${realCommon}\0${realRoot}`).digest('hex');

  return {
    root: realRoot,
    gitDir: safeRealpath(gitDir),
    commonDir: realCommon,
    prefix,
    id,
    git: git.at(realRoot),
  };
}

/**
 * Current branch name, or null for a detached HEAD.
 * @param {Repository} repo
 */
export async function getCurrentBranch(repo) {
  const result = await repo.git.run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (result.code === 0) return result.stdout.trim();
  if (result.code === 1) return null;
  throw new GitError(`Could not read the current branch: ${result.stderr.trim()}`, {
    code: result.code,
  });
}

/**
 * Commit id of HEAD, or null on an unborn branch (no commits yet).
 * @param {Repository} repo
 */
export async function getHeadCommit(repo) {
  const result = await repo.git.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  return result.code === 0 ? result.stdout.trim() : null;
}

/**
 * Reports a merge, cherry-pick, revert, rebase or am that is in progress.
 * @param {Repository} repo
 * @returns {'merge' | 'cherry-pick' | 'revert' | 'rebase' | 'am' | null}
 */
export function getOperationInProgress(repo) {
  const has = (name) => existsSync(path.join(repo.gitDir, name));
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  if (has('rebase-merge') || has('rebase-apply/rebasing')) return 'rebase';
  if (has('rebase-apply/applying')) return 'am';
  if (has('rebase-apply')) return 'rebase';
  return null;
}

/**
 * Read a single Git configuration value; null when unset.
 * @param {Repository} repo
 * @param {string} key
 */
export async function getConfigValue(repo, key) {
  const result = await repo.git.run(['config', '--get', key]);
  if (result.code === 0) return result.stdout.trim();
  if (result.code === 1) return null;
  throw new GitError(`Could not read Git configuration "${key}": ${result.stderr.trim()}`, {
    code: result.code,
  });
}
