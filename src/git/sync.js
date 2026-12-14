import { statSync } from 'node:fs';
import path from 'node:path';
import { stripProgress } from '../engine/progress.js';
import { GitError, UsageError } from '../utils/errors.js';
import { classifyPushFailure } from './remote.js';

const CONNECTION_HINTS = {
  auth: 'The remote rejected the credentials. Check that your SSH key is loaded or your HTTPS token is stored in a credential helper, and that you have access.',
  network: 'The remote could not be reached. Check your network connection, VPN or proxy.',
};

const PULL_MODES = { 'ff-only': ['--ff-only'], rebase: ['--rebase'], merge: ['--no-rebase'] };

export class SyncService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  async fetch({ remote = null, prune = true, background = false } = {}) {
    const remotes = await this.#repo.remotes.list();
    if (remotes.length === 0) throw new UsageError('No Git remote is configured.', { hint: 'Add one with "git remote add origin <url>".' });
    if (remote !== null && !remotes.includes(remote)) throw new UsageError(`Unknown remote "${remote}".`);
    const args = ['fetch', ...(prune ? ['--prune'] : []), ...(background ? ['--quiet'] : ['--progress']), ...(remote ? [remote] : ['--all'])];
    const env = this.#repo.git.env;
    const git = background ? this.#repo.git.withEnv({ GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '30' }) : this.#repo.git;
    return this.#run(args, 'Fetch failed', undefined, git);
  }

  lastFetched() {
    const times = [path.join(this.#repo.gitDir, 'FETCH_HEAD'), path.join(this.#repo.commonDir, 'FETCH_HEAD')].map((file) => {
      try {
        return statSync(file).mtimeMs;
      } catch {
        return 0;
      }
    });
    const newest = Math.max(...times);
    return newest ? Math.round(newest) : null;
  }


  async pull({ mode = 'ff-only' } = {}) {
    const flags = PULL_MODES[mode];
    if (!flags) throw new UsageError(`Unknown pull mode "${mode}".`);
    const branch = await this.#repo.currentBranch();
    if (!branch) throw new UsageError('HEAD is detached: there is no branch to pull into.');
    if (!(await this.#repo.remotes.upstream())) {
      throw new UsageError(`"${branch}" has no upstream branch to pull from.`, { hint: 'Push it first to set the upstream.' });
    }
    return this.#run(['pull', '--progress', ...flags], 'Pull failed', (stderr) =>
      /Not possible to fast-forward|diverging branches/i.test(stderr)
        ? 'Your branch and its upstream have both new commits. Pull with "rebase" or "merge" instead.'
        : /conflict/i.test(stderr)
          ? 'Resolve the conflicts in the Changes view, then continue (or abort).'
          : undefined,
    );
  }

  async #run(args, failure, hintFor = () => undefined, git = this.#repo.git) {
    const result = await git.run(args);
    if (result.code !== 0) {
      const network = classifyPushFailure(result.stderr);
      const detail = stripProgress(result.stderr).trim().split('\n').filter(Boolean).slice(-3).join('\n');
      throw new GitError(`${failure}: ${detail || `exit code ${result.code}`}`, {
        args,
        code: result.code,
        stderr: result.stderr,
        hint: hintFor(result.stderr) ?? CONNECTION_HINTS[network.kind],
      });
    }
    return { stdout: result.stdout, stderr: result.stderr };
  }
}
