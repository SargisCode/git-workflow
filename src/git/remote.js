import { getConfigValue } from './repository.js';

/** @param {import('./repository.js').Repository} repo */
export async function listRemotes(repo) {
  const stdout = await repo.git.output(['remote']);
  return stdout
    .split('\n')
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * Upstream of the current branch as "remote/branch", or null when none is configured.
 * @param {import('./repository.js').Repository} repo
 */
export async function getUpstream(repo) {
  const result = await repo.git.run([
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{upstream}',
  ]);
  return result.code === 0 ? result.stdout.trim() || null : null;
}

/**
 * Where a plain `git push` sends the current branch (honours push.default,
 * remote.pushDefault and branch.<name>.pushRemote). Null when Git cannot tell.
 * @param {import('./repository.js').Repository} repo
 */
export async function getPushDestination(repo) {
  const result = await repo.git.run([
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{push}',
  ]);
  return result.code === 0 ? result.stdout.trim() || null : null;
}

/**
 * Where a plain `git push` of `branch` goes, as Git itself resolves it (push.default,
 * pushRemote, push refspecs), or null when Git cannot resolve a single destination: then
 * native `git push` refuses too (for example push.default=simple with an upstream branch
 * of another name, or push.default=nothing).
 *
 * @param {import('./repository.js').Repository} repo
 * @param {string} branch
 * @returns {Promise<{ remote: string, ref: string, tracking: string } | null>}
 *   remote: remote name; ref: the branch on the remote ("refs/heads/..."); tracking: the
 *   local remote-tracking ref of that branch.
 */
export async function getPushTarget(repo, branch) {
  const result = await repo.git.run([
    'for-each-ref',
    '--format=%(push:remotename)%00%(push:remoteref)%00%(push)%00%(upstream)',
    `refs/heads/${branch}`,
  ]);
  if (result.code !== 0) return null;
  const [remote, remoteRef, tracking, upstream] = result.stdout.replace(/\n$/, '').split('\0');
  if (!remote || !tracking) return null;
  let ref = remoteRef;
  if (!ref) {
    // No push refspec: the push goes to the upstream's branch when @{push} is the upstream
    // (push.default=upstream, or simple with the same name), otherwise to the same name.
    ref = tracking === upstream ? await getConfigValue(repo, `branch.${branch}.merge`) : `refs/heads/${branch}`;
  }
  if (!ref || !ref.startsWith('refs/heads/')) return null;
  return { remote, ref, tracking };
}

/**
 * Commits ahead of / behind a reference (from the last fetch; no network access).
 * @param {import('./repository.js').Repository} repo
 * @param {string} [ref] "@{upstream}" (default) or "@{push}".
 */
export async function getAheadBehind(repo, ref = '@{upstream}') {
  const result = await repo.git.run(['rev-list', '--left-right', '--count', `${ref}...HEAD`]);
  if (result.code !== 0) return null;
  const [behind, ahead] = result.stdout.trim().split(/\s+/).map(Number);
  return { ahead, behind };
}

/**
 * Number of commits on HEAD that are not on any remote-tracking branch of `remote`.
 * @param {import('./repository.js').Repository} repo
 * @param {string} remote
 */
export async function countUnpushedCommits(repo, remote) {
  const result = await repo.git.run([
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    `--remotes=${remote}`,
  ]);
  return result.code === 0 ? Number(result.stdout.trim()) : null;
}

/**
 * Remote URL used for pushing, with any embedded credentials removed.
 * @param {import('./repository.js').Repository} repo
 * @param {string} remote
 */
export async function getRemoteUrl(repo, remote) {
  const result = await repo.git.run(['remote', 'get-url', '--push', remote]);
  return result.code === 0 ? redactUrl(result.stdout.trim()) : null;
}

/** Remove "user:password@" from URLs so secrets are never printed. */
export function redactUrl(url) {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, '$1');
}

/**
 * The remote a new branch would be pushed to, following Git's own precedence.
 * @param {import('./repository.js').Repository} repo
 * @param {string} branch
 * @param {string[]} remotes
 * @returns {Promise<{ remote: string | null, ambiguous: boolean }>}
 */
export async function resolveDefaultRemote(repo, branch, remotes) {
  for (const key of [
    `branch.${branch}.pushRemote`,
    'remote.pushDefault',
    `branch.${branch}.remote`,
  ]) {
    const value = await getConfigValue(repo, key);
    if (value && remotes.includes(value)) return { remote: value, ambiguous: false };
  }
  if (remotes.length === 1) return { remote: remotes[0], ambiguous: false };
  if (remotes.includes('origin')) return { remote: 'origin', ambiguous: remotes.length > 1 };
  return { remote: null, ambiguous: remotes.length > 1 };
}

/**
 * Run `git push` with the given arguments (terminal attached for credentials).
 * @param {import('./repository.js').Repository} repo
 * @param {string[]} args Arguments after "push".
 */
export function push(repo, args = []) {
  return repo.git.interactive(['push', ...args]);
}

const AUTH = {
  kind: 'auth',
  message: 'Push failed: authentication or authorization was rejected by the remote.',
  hint: 'Check your credentials (SSH key loaded? "ssh -T git@<host>"; HTTPS token valid and stored in your credential helper?) and that you have write access to the repository.',
};
const NETWORK = {
  kind: 'network',
  message: 'Push failed: the remote could not be reached.',
  hint: 'Check your network connection, VPN or proxy settings, then run "git push" again. No local data was changed.',
};

/** Checked in order: specific causes first, generic symptoms last. */
const FAILURE_PATTERNS = [
  {
    kind: 'hook',
    pattern: /pre-push hook declined|pre-receive hook declined|hook declined/i,
    message: 'Push failed: a hook rejected the push.',
    hint: 'Read the hook output above, fix the reported problem and push again. Hooks are never bypassed.',
  },
  {
    kind: 'protected',
    pattern: /protected branch|GH006|cannot force-push|not allowed to push/i,
    message: 'Push failed: the remote branch is protected.',
    hint: 'Push to a feature branch and open a pull request instead.',
  },
  {
    kind: 'rejected',
    pattern: /\[rejected\]|non-fast-forward|fetch first|updates were rejected|stale info/i,
    message: 'Push rejected: the remote branch has commits that you do not have locally.',
    hint: 'Integrate them first ("git pull --rebase" or "git pull"), then push again. This tool never force-pushes.',
  },
  {
    ...AUTH,
    pattern:
      /authentication failed|could not read (username|password)|invalid username or password|permission denied \(publickey|permission to \S+ denied|access denied|returned error: 40[13]|\b40[13] (forbidden|unauthorized)|terminal prompts disabled|password authentication was removed|invalid credentials/i,
  },
  {
    ...NETWORK,
    pattern:
      /could not resolve (host|hostname|proxy)|failed to connect|connection (timed out|refused|reset)|operation timed out|network is unreachable|no route to host|ssl_|gnutls|tls connection|proxy/i,
  },
  { ...AUTH, pattern: /repository not found|could not read from remote repository/i },
  {
    ...NETWORK,
    pattern:
      /the remote end hung up unexpectedly|early eof|rpc failed|unexpected disconnect|unable to access/i,
  },
];

/**
 * Classify a failed push from Git's stderr so the user gets an actionable message.
 * @param {string} stderr
 */
export function classifyPushFailure(stderr) {
  for (const candidate of FAILURE_PATTERNS) {
    if (candidate.pattern.test(stderr)) {
      return { kind: candidate.kind, message: candidate.message, hint: candidate.hint };
    }
  }
  return {
    kind: 'unknown',
    message: 'Push failed.',
    hint: 'See the Git output above for details. Nothing was changed locally.',
  };
}
