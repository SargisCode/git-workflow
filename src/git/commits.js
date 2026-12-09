import { getConfigValue } from './repository.js';

/**
 * Create a commit from the current index.
 *
 * Each paragraph is passed as its own `-m` argument (Git joins them with blank lines).
 * The message is never interpolated into a shell. Hooks run normally: --no-verify is
 * never used, and `-a`/`--allow-empty` are never added, so unstaged changes are not
 * included and an empty commit is refused by Git itself.
 *
 * @param {import('./repository.js').Repository} repo
 * @param {string[]} paragraphs Header first, then optional body and footer paragraphs.
 */
export async function createCommit(repo, paragraphs) {
  const args = ['commit'];
  for (const paragraph of paragraphs) args.push('-m', paragraph);
  return repo.git.interactive(args);
}

/**
 * Short id and subject of HEAD.
 * @param {import('./repository.js').Repository} repo
 */
export async function getLastCommit(repo) {
  const result = await repo.git.run(['log', '-1', '--format=%h%x00%s']);
  if (result.code !== 0) return null;
  const [sha, subject] = result.stdout.trim().split('\0');
  return { sha, subject };
}

/**
 * Hand the command to native Git with the terminal attached (used for merge commits,
 * where Git has prepared the message itself).
 *
 * @param {import('./repository.js').Repository} repo
 * @param {string[]} args
 */
export function runNative(repo, args) {
  return repo.git.interactive(args);
}

/**
 * Explains why Git cannot create a commit with the configured identity, or null.
 * Uses `git var`, which applies the same rules as `git commit` (config, environment).
 *
 * @param {import('./repository.js').Repository} repo
 */
export async function getIdentityProblem(repo) {
  for (const variable of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    const result = await repo.git.run(['var', variable]);
    if (result.code !== 0) {
      return result.stderr.trim().split('\n').filter(Boolean).pop() || `${variable} is not set`;
    }
  }
  return null;
}

/**
 * Commit signing that Git will apply on its own (commit.gpgsign), for display only.
 * @param {import('./repository.js').Repository} repo
 * @returns {Promise<string | null>} e.g. "openpgp", "ssh", "x509", or null when off.
 */
export async function getSigningFormat(repo) {
  if ((await getConfigValue(repo, 'commit.gpgsign'))?.toLowerCase() !== 'true') return null;
  return (await getConfigValue(repo, 'gpg.format')) ?? 'openpgp';
}
