import { rmSync } from 'node:fs';
import path from 'node:path';
import { GitError, UsageError, WorkflowError } from '../utils/errors.js';
import { classifyPushFailure } from './remote.js';

const QUIET_EDITOR = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' };
const RESET_MODES = new Set(['soft', 'mixed', 'hard']);
const CONNECTION_HINTS = {
  auth: 'The remote rejected the credentials. Check that your SSH key is loaded or your HTTPS token is stored in a credential helper, and that you have access.',
  network: 'The remote could not be reached. Check your network connection, VPN or proxy.',
};

const DIRTY_HINT = 'Commit or stash your changes first, then try again.';

function dirtyHint(stderr) {
  return /would be overwritten|uncommitted changes|unstaged changes|Please commit or stash|local changes/i.test(stderr) ? DIRTY_HINT : undefined;
}

export class GitOperations {
  #repo;
  #trash;

  constructor(repo, { trash = null } = {}) {
    this.#repo = repo;
    this.#trash = trash;
  }

  get #git() {
    return this.#repo.git;
  }

  async merge({ ref, noFastForward = false }) {
    await this.#requireBranch('merge into');
    await this.#requireIdle();
    const target = await this.#requireCommit(ref, 'Choose a branch to merge.');
    if ((await this.#repo.headCommit()) && (await this.#isAncestor(target, 'HEAD'))) return { upToDate: true };
    return this.#run(['merge', '--no-edit', noFastForward ? '--no-ff' : '--ff', target], `Could not merge "${target}"`, (stderr) => dirtyHint(stderr) ?? (/refusing to merge unrelated histories/i.test(stderr) ? 'The two branches share no history.' : undefined), QUIET_EDITOR);
  }

  async rebase({ onto }) {
    await this.#requireBranch('rebase');
    await this.#requireIdle();
    const target = await this.#requireCommit(onto, 'Choose a branch to rebase onto.');
    return this.#run(['rebase', target], `Could not rebase onto "${target}"`, dirtyHint, QUIET_EDITOR);
  }

  async cherryPick({ sha }) {
    await this.#requireIdle();
    const target = await this.#requireCommit(sha, 'Choose a commit to cherry-pick.');
    const parents = await this.#parents(target);
    const args = ['cherry-pick', ...(parents.length > 1 ? ['-m', '1'] : []), target];
    return this.#run(args, 'Could not cherry-pick the commit', (stderr) => dirtyHint(stderr) ?? (/previous cherry-pick is now empty|nothing to commit/i.test(stderr) ? 'Its changes are already on this branch.' : undefined), QUIET_EDITOR);
  }

  async revert({ sha }) {
    await this.#requireIdle();
    const target = await this.#requireCommit(sha, 'Choose a commit to revert.');
    const parents = await this.#parents(target);
    const args = ['revert', '--no-edit', ...(parents.length > 1 ? ['-m', '1'] : []), target];
    return this.#run(args, 'Could not revert the commit', dirtyHint, QUIET_EDITOR);
  }

  async reset({ sha, mode = 'mixed' }) {
    if (!RESET_MODES.has(mode)) throw new UsageError('Choose soft, mixed or hard.');
    await this.#requireIdle();
    const target = await this.#requireCommit(sha, 'Choose a commit to reset to.');
    return this.#run(['reset', '--quiet', `--${mode}`, target], 'Could not reset the branch');
  }

  async lastCommit() {
    const head = await this.#repo.headCommit();
    if (!head) return null;
    const result = await this.#git.run(['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%B%x1f%P', 'HEAD']);
    if (result.code !== 0) return null;
    const [sha, short, subject, message, parents] = result.stdout.replace(/\n$/, '').split('\x1f');
    const containing = await this.#git.run(['branch', '-r', '--contains', sha]);
    const pushedTo = containing.code === 0 ? containing.stdout.split('\n').map((line) => line.trim()).filter((line) => line && !line.includes(' -> ')) : [];
    return { sha, short, subject, message: message.replace(/\s+$/, ''), parents: parents.split(' ').filter(Boolean), pushedTo };
  }

  async undoLastCommit({ sha }) {
    await this.#requireIdle();
    const last = await this.lastCommit();
    if (!last) throw new UsageError('There is no commit to undo.');
    if (sha && last.sha !== sha) throw new WorkflowError('The last commit changed in the meantime.', { hint: 'Look at it again before undoing it.' });
    if (last.parents.length === 0) throw new WorkflowError('This is the first commit of the repository, so there is nothing to go back to.');
    if (last.parents.length > 1) throw new WorkflowError('The last commit is a merge.', { hint: 'Use Reset in History to go back to one of its parents.' });
    await this.#run(['reset', '--quiet', '--soft', 'HEAD~1'], 'Could not undo the last commit');
    return last;
  }

  async amend({ message = null }) {
    await this.#requireIdle();
    if (!(await this.#repo.headCommit())) throw new UsageError('There is no commit to amend yet.');
    if (message !== null && (typeof message !== 'string' || !message.trim())) throw new UsageError('Write a commit message.');
    const args = ['commit', '--amend', '--allow-empty', ...(message === null ? ['--no-edit'] : ['--cleanup=strip', '-F', '-'])];
    const result = await this.#git.withEnv(QUIET_EDITOR).run(args, message === null ? {} : { input: `${message.trim()}\n` });
    if (result.code !== 0) throw this.#error(args, 'Could not amend the last commit', result);
    return { stdout: result.stdout, stderr: result.stderr };
  }

  async discard({ paths }) {
    if (!Array.isArray(paths) || paths.length === 0) throw new UsageError('Choose the files to discard.');
    if (paths.some((entry) => typeof entry !== 'string' || !entry || entry.includes('\0') || path.isAbsolute(entry) || entry.split(/[\\/]/).includes('..'))) {
      throw new UsageError('File paths must be relative to the repository root.');
    }
    const status = await this.#git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths]);
    if (status.code !== 0) throw this.#error(['status'], 'Could not read the status', status);
    const untracked = [];
    const tracked = [];
    const conflicted = [];
    const records = status.stdout.split('\0');
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (!record) continue;
      const code = record.slice(0, 2);
      const file = record.slice(3);
      if (code[0] === 'R' || code[0] === 'C') i += 1;
      if (code === '??') untracked.push(file);
      else if (/U|AA|DD/.test(code)) conflicted.push(file);
      else if (code[1] !== ' ') tracked.push(file);
    }
    if (conflicted.length) throw new WorkflowError(`${conflicted.join(', ')} ${conflicted.length === 1 ? 'has' : 'have'} conflicts.`, { hint: 'Resolve the conflicts instead of discarding.' });
    if (tracked.length) {
      const args = ['restore', '--worktree', '--', ...tracked];
      const result = await this.#git.run(args);
      if (result.code !== 0) throw this.#error(args, 'Could not discard the changes', result);
    }
    for (const file of untracked) {
      const full = path.join(this.#repo.root, file);
      if (this.#trash) await this.#trash(full);
      else rmSync(full, { force: true, recursive: true });
    }
    return { tracked, untracked, trashed: Boolean(this.#trash) };
  }

  async forcePush() {
    const branch = await this.#requireBranch('push');
    const target = await this.#repo.remotes.pushTarget(branch);
    if (!target) throw new UsageError(`"${branch}" has no upstream to push to.`, { hint: 'Push it normally first to publish it.' });
    const args = ['push', '--force-with-lease', '--porcelain', target.remote, `HEAD:${target.ref}`];
    const result = await this.#git.run(args);
    if (result.code !== 0) {
      const stale = /stale info|rejected/i.test(`${result.stdout}\n${result.stderr}`);
      throw this.#error(args, 'Force push failed', result, stale ? 'Someone pushed to the branch since your last fetch. Fetch, look at their commits, and pull or rebase before pushing again.' : undefined);
    }
    return { ...target, branch };
  }

  async deleteRemoteBranch({ name }) {
    if (typeof name !== 'string' || !name || name.startsWith('-')) throw new UsageError('Choose a remote branch.');
    const remotes = await this.#repo.remotes.list();
    const remote = remotes.filter((entry) => name.startsWith(`${entry}/`)).sort((a, b) => b.length - a.length)[0];
    if (!remote) throw new UsageError(`"${name}" is not a remote branch.`);
    const branch = name.slice(remote.length + 1);
    const exists = await this.#git.run(['show-ref', '--verify', '--quiet', `refs/remotes/${name}`]);
    if (exists.code !== 0) throw new UsageError(`There is no remote branch "${name}".`);
    const head = await this.#git.run(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`]);
    if (head.code === 0 && head.stdout.trim() === name) throw new WorkflowError(`"${name}" is the remote's default branch and cannot be deleted from here.`);
    const args = ['push', remote, '--delete', `refs/heads/${branch}`];
    const result = await this.#git.run(args);
    if (result.code !== 0) throw this.#error(args, `Could not delete "${name}"`, result);
    return { remote, branch };
  }

  async #run(args, failure, hintFor = () => undefined, env = null) {
    const git = env ? this.#git.withEnv(env) : this.#git;
    const result = await git.run(args);
    if (result.code !== 0) throw this.#error(args, failure, result, hintFor(`${result.stdout}\n${result.stderr}`));
    return { stdout: result.stdout, stderr: result.stderr };
  }

  #error(args, failure, result, hint) {
    const output = `${result.stderr}\n${result.stdout}`.trim();
    const detail = output.split('\n').filter(Boolean).slice(-3).join('\n');
    return new GitError(`${failure}: ${detail || `exit code ${result.code}`}`, {
      args,
      code: result.code,
      stderr: result.stderr,
      hint: hint ?? CONNECTION_HINTS[classifyPushFailure(result.stderr).kind],
    });
  }

  async #requireBranch(action) {
    const branch = await this.#repo.currentBranch();
    if (!branch) throw new UsageError(`HEAD is detached: switch to a branch to ${action}.`);
    return branch;
  }

  async #requireIdle() {
    const operation = this.#repo.operationInProgress();
    if (operation) throw new WorkflowError(`A ${operation} is in progress.`, { hint: 'Finish it (continue) or abort it first.' });
  }

  async #requireCommit(ref, message) {
    if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new UsageError(message);
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (result.code !== 0) throw new UsageError(`"${ref}" is not a commit or branch.`);
    return ref;
  }

  async #parents(ref) {
    const result = await this.#git.run(['rev-list', '--parents', '-n', '1', ref]);
    return result.code === 0 ? result.stdout.trim().split(' ').slice(1) : [];
  }

  async #isAncestor(ancestor, descendant) {
    return (await this.#git.run(['merge-base', '--is-ancestor', ancestor, descendant])).code === 0;
  }
}
