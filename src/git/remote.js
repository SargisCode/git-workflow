import { GitError, UsageError, WorkflowError } from '../utils/errors.js';

export function redactUrl(url) {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, '$1');
}

export class RemoteService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async list() {
    const stdout = await this.#git.output(['remote']);
    return stdout
      .split('\n')
      .map((name) => name.trim())
      .filter(Boolean);
  }

  upstream() {
    return this.#symbolic('@{upstream}');
  }

  pushDestination() {
    return this.#symbolic('@{push}');
  }

  async pushTarget(branch) {
    const result = await this.#git.run([
      'for-each-ref',
      '--format=%(push:remotename)%00%(push:remoteref)%00%(push)%00%(upstream)',
      `refs/heads/${branch}`,
    ]);
    if (result.code !== 0) return null;
    const [remote, remoteRef, tracking, upstream] = result.stdout.replace(/\n$/, '').split('\0');
    if (!remote || !tracking) return null;
    const ref =
      remoteRef ||
      (tracking === upstream ? await this.#repo.configValue(`branch.${branch}.merge`) : `refs/heads/${branch}`);
    if (!ref?.startsWith('refs/heads/')) return null;
    return { remote, ref, tracking };
  }

  async aheadBehind(ref = '@{upstream}') {
    const result = await this.#git.run(['rev-list', '--left-right', '--count', `${ref}...HEAD`]);
    if (result.code !== 0) return null;
    const [behind, ahead] = result.stdout.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

  async countUnpushedCommits(remote) {
    const result = await this.#git.run(['rev-list', '--count', 'HEAD', '--not', `--remotes=${remote}`]);
    return result.code === 0 ? Number(result.stdout.trim()) : null;
  }

  async url(remote) {
    const result = await this.#git.run(['remote', 'get-url', '--push', remote]);
    return result.code === 0 ? redactUrl(result.stdout.trim()) : null;
  }

  async defaultRemote(branch, remotes) {
    for (const key of [`branch.${branch}.pushRemote`, 'remote.pushDefault', `branch.${branch}.remote`]) {
      const value = await this.#repo.configValue(key);
      if (value && remotes.includes(value)) return { remote: value, ambiguous: false };
    }
    if (remotes.length === 1) return { remote: remotes[0], ambiguous: false };
    if (remotes.includes('origin')) return { remote: 'origin', ambiguous: remotes.length > 1 };
    return { remote: null, ambiguous: remotes.length > 1 };
  }

  push(args = []) {
    return this.#git.interactive(['push', ...args]);
  }

  async details() {
    const names = await this.list();
    return Promise.all(
      names.map(async (name) => {
        const fetch = await this.#git.run(['remote', 'get-url', name]);
        const push = await this.#git.run(['remote', 'get-url', '--push', name]);
        const fetchUrl = fetch.code === 0 ? redactUrl(fetch.stdout.trim()) : null;
        const pushUrl = push.code === 0 ? redactUrl(push.stdout.trim()) : fetchUrl;
        return { name, fetchUrl, pushUrl: pushUrl === fetchUrl ? null : pushUrl };
      }),
    );
  }

  async add(name, url) {
    await this.#validateName(name);
    if ((await this.list()).includes(name)) throw new WorkflowError(`A remote "${name}" already exists.`);
    return this.#change(['remote', 'add', name, url], `Could not add remote "${name}"`);
  }

  async rename(from, to) {
    await this.#requireRemote(from);
    await this.#validateName(to);
    if ((await this.list()).includes(to)) throw new WorkflowError(`A remote "${to}" already exists.`);
    return this.#change(['remote', 'rename', from, to], `Could not rename remote "${from}"`);
  }

  async remove(name) {
    await this.#requireRemote(name);
    return this.#change(['remote', 'remove', name], `Could not remove remote "${name}"`);
  }

  async setUrl(name, url) {
    await this.#requireRemote(name);
    return this.#change(['remote', 'set-url', name, url], `Could not change the address of "${name}"`);
  }

  async #validateName(name) {
    if (typeof name !== 'string' || !name || name.startsWith('-') || /[\s/]/.test(name)) throw new UsageError(`"${name ?? ''}" is not a valid remote name.`);
    const result = await this.#git.run(['check-ref-format', `refs/remotes/${name}/x`]);
    if (result.code !== 0) throw new UsageError(`"${name}" is not a valid remote name.`);
  }

  async #requireRemote(name) {
    if (!(await this.list()).includes(name)) throw new UsageError(`There is no remote "${name}".`);
  }

  async #change(args, failure) {
    const result = await this.#git.run(args);
    if (result.code !== 0) {
      throw new GitError(`${failure}: ${result.stderr.trim() || `exit code ${result.code}`}`, { args, code: result.code, stderr: result.stderr });
    }
    return true;
  }

  async #symbolic(ref) {
    const result = await this.#git.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', ref]);
    return result.code === 0 ? result.stdout.trim() || null : null;
  }
}

const AUTH = {
  kind: 'auth',
  message: 'Push failed: authentication or authorization was rejected by the remote.',
  hint: 'Check your credentials (SSH key loaded? "ssh -T git@<host>"; HTTPS token valid and stored in your credential helper?) and that you have write access to the repository.',
};
const NETWORK = {
  kind: 'network',
  message: 'Push failed: the remote could not be reached.',
  hint: 'Check your network connection, VPN or proxy settings, then push again. No local data was changed.',
};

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
    hint: 'Integrate them first ("git pull --rebase" or "git pull"), then push again. Push never force-pushes: use Force push only if you rewrote this branch on purpose.',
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
