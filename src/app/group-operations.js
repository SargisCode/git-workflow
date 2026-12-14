import { existsSync } from 'node:fs';
import path from 'node:path';
import { GitClient } from '../git/git-client.js';
import { Repository } from '../git/repository.js';
import { UsageError } from '../utils/errors.js';
import { dependencyOrder } from './groups.js';

export const GROUP_OPERATIONS = Object.freeze(['status', 'fetch', 'pull', 'push', 'health', 'compare']);
const COMMIT_LIMIT = 300;
const FIELD = '\x1f';
const RECORD = '\x1e';

const lastLine = (text) => text.trim().split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? '';

function requireRef(value, what) {
  if (typeof value !== 'string' || !value.trim() || value.trim().startsWith('-') || /[\s~^:?*[\\\0]|\.\.|@\{/.test(value.trim())) throw new UsageError(`Enter a valid ${what}.`);
  return value.trim();
}

function dateFilter(value, what) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) throw new UsageError(`Enter the ${what} date as YYYY-MM-DD.`);
  return value;
}

export class GroupOperations {
  #env;
  #overview;

  constructor({ env, overview }) {
    this.#env = env;
    this.#overview = overview;
  }

  plan(group) {
    const order = dependencyOrder(group);
    const dependsOn = (dir) => group.dependencies.filter((entry) => entry.repository === dir).map((entry) => entry.dependsOn);
    return { name: group.name, order: order.map((dir) => ({ path: dir, name: path.basename(dir), dependsOn: dependsOn(dir) })) };
  }

  async #open(dir) {
    if (!existsSync(dir)) throw new UsageError('The folder no longer exists.');
    return Repository.open(new GitClient({ cwd: dir, env: this.#env }));
  }

  async run(group, dir, operation, options = {}) {
    if (!group.repositories.includes(dir)) throw new UsageError(`${dir} is not in "${group.name}".`);
    if (!GROUP_OPERATIONS.includes(operation)) throw new UsageError('Choose status, fetch, pull, push, health or compare.');
    const base = { path: dir, name: path.basename(dir), operation };
    try {
      const outcome = await this.#run(dir, operation, options);
      return { ...base, ...outcome };
    } catch (error) {
      return { ...base, status: 'failed', message: error.message };
    }
  }

  async #run(dir, operation, options) {
    if (operation === 'status') {
      const item = await this.#overview.inspect(dir);
      if (item.state === 'missing' || item.state === 'error') return { status: 'failed', message: item.error ?? 'The folder no longer exists.', item };
      return { status: 'ok', message: describeState(item), item };
    }
    const repo = await this.#open(dir);
    if (operation === 'fetch') {
      const remotes = (await repo.git.output(['remote'])).split('\n').filter(Boolean);
      if (!remotes.length) return { status: 'skipped', message: 'No remote to fetch from.' };
      await repo.sync.fetch({});
      return { status: 'ok', message: `Fetched from ${remotes.join(', ')}.` };
    }
    if (operation === 'pull') {
      const skip = await this.#pullBlocker(repo);
      if (skip) return { status: 'skipped', message: skip };
      const result = await repo.sync.pull({ mode: 'ff-only' });
      return { status: 'ok', message: /Already up to date/i.test(`${result.stdout}\n${result.stderr}`) ? 'Already up to date.' : 'Fast-forwarded to the upstream branch.' };
    }
    if (operation === 'push') return this.#push(repo);
    if (operation === 'health') return this.#health(repo);
    return this.#compare(repo, options);
  }

  async #pullBlocker(repo) {
    if (repo.operationInProgress()) return 'An operation such as a merge or rebase is in progress.';
    const branch = await repo.currentBranch();
    if (!branch) return 'HEAD is detached, so there is no branch to pull into.';
    if (!(await repo.remotes.upstream())) return `"${branch}" has no upstream branch.`;
    return null;
  }

  async #push(repo) {
    const blocker = await this.#pullBlocker(repo);
    if (blocker) return { status: 'skipped', message: blocker.replace('pull into', 'push') };
    const counts = await repo.remotes.aheadBehind();
    if (!counts.ahead) return { status: 'skipped', message: 'Nothing to push.' };
    if (counts.behind) return { status: 'skipped', message: `The upstream has ${counts.behind} commit${counts.behind === 1 ? '' : 's'} this branch lacks. Pull first; git-workflow never force-pushes.` };
    const branch = await repo.currentBranch();
    const remote = (await repo.git.output(['config', '--get', `branch.${branch}.remote`])).trim();
    const merge = (await repo.git.output(['config', '--get', `branch.${branch}.merge`])).trim();
    if (!remote || !merge.startsWith('refs/heads/') || remote === '.') return { status: 'skipped', message: 'The upstream is not a branch on a remote.' };
    const result = await repo.git.run(['push', '--porcelain', '--', remote, `refs/heads/${branch}:${merge}`]);
    if (result.code !== 0) throw new UsageError(`Push failed: ${lastLine(result.stderr) || `exit code ${result.code}`}`);
    return { status: 'ok', message: `Pushed ${counts.ahead} commit${counts.ahead === 1 ? '' : 's'} to ${remote}.` };
  }

  async #health(repo) {
    const problems = [];
    const notes = [];
    if (repo.operationInProgress()) problems.push('An operation such as a merge or rebase is in progress.');
    const status = await repo.index.status();
    const conflicts = status.filter((entry) => entry.kind === 'unmerged').length;
    if (conflicts) problems.push(`${conflicts} file${conflicts === 1 ? ' has' : 's have'} conflicts.`);
    const branch = await repo.currentBranch();
    if (!branch) problems.push('HEAD is detached.');
    else if (!(await repo.remotes.upstream())) notes.push(`"${branch}" has no upstream branch.`);
    else {
      const counts = await repo.remotes.aheadBehind();
      if (counts.ahead && counts.behind) problems.push(`Diverged from the upstream: ${counts.ahead} ahead, ${counts.behind} behind.`);
      else if (counts.behind) notes.push(`${counts.behind} behind the upstream.`);
      else if (counts.ahead) notes.push(`${counts.ahead} not pushed.`);
    }
    const fsck = await repo.git.run(['fsck', '--connectivity-only', '--no-progress', '--no-dangling']);
    if (fsck.code !== 0) problems.push(`git fsck found problems: ${lastLine(fsck.stderr || fsck.stdout)}`);
    if (status.length - conflicts) notes.push(`${status.length - conflicts} uncommitted change${status.length - conflicts === 1 ? '' : 's'}.`);
    if (problems.length) return { status: 'failed', message: problems.join(' '), notes };
    return { status: 'ok', message: notes.length ? `Healthy. ${notes.join(' ')}` : 'Healthy.', notes };
  }

  async #resolve(repo, name) {
    for (const candidate of [`refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/origin/${name}`, `refs/tags/${name}`]) {
      const result = await repo.git.run(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
      if (result.code === 0) return { ref: candidate.replace(/^refs\/(heads|remotes|tags)\//, ''), sha: result.stdout.trim() };
    }
    return null;
  }

  async #compare(repo, { branch, base } = {}) {
    const target = requireRef(branch, 'branch name');
    const against = requireRef(base || 'main', 'base branch');
    const [left, right] = [await this.#resolve(repo, against), await this.#resolve(repo, target)];
    if (!right) return { status: 'skipped', message: `No branch named ${target}.`, compare: { exists: false } };
    if (!left) return { status: 'skipped', message: `No base branch named ${against}.`, compare: { exists: true, branch: right.ref } };
    const counts = (await repo.git.output(['rev-list', '--left-right', '--count', `${left.sha}...${right.sha}`])).trim().split(/\s+/).map(Number);
    const [behind, ahead] = counts;
    const compare = { exists: true, branch: right.ref, base: left.ref, ahead, behind };
    const message = ahead || behind ? `${right.ref}: ${ahead} ahead, ${behind} behind ${left.ref}.` : `${right.ref} is the same as ${left.ref}.`;
    return { status: 'ok', message, compare };
  }

  async commits(group, { author = null, since = null, until = null, branch = null, limit = COMMIT_LIMIT } = {}) {
    const after = dateFilter(since, 'start');
    const before = dateFilter(until, 'end');
    const who = author === null || author === undefined || author === '' ? null : String(author);
    if (who !== null && (who.length > 200 || /[\0\n]/.test(who))) throw new UsageError('Enter an author name or email.');
    const ref = branch ? requireRef(branch, 'branch name') : null;
    const max = Math.max(1, Math.min(COMMIT_LIMIT, Number(limit) || COMMIT_LIMIT));
    const commits = [];
    const skipped = [];
    for (const dir of group.repositories) {
      let repo;
      try {
        repo = await this.#open(dir);
      } catch (error) {
        skipped.push({ path: dir, name: path.basename(dir), message: error.message });
        continue;
      }
      let start = 'HEAD';
      if (ref) {
        const found = await this.#resolve(repo, ref);
        if (!found) {
          skipped.push({ path: dir, name: path.basename(dir), message: `No branch named ${ref}.` });
          continue;
        }
        start = found.sha;
      }
      const args = ['log', `--max-count=${max}`, '--fixed-strings', '--regexp-ignore-case', `--format=%H${FIELD}%h${FIELD}%an${FIELD}%ae${FIELD}%aI${FIELD}%s${RECORD}`];
      if (who) args.push(`--author=${who}`);
      if (after) args.push(`--since=${after}T00:00:00`);
      if (before) args.push(`--until=${before}T23:59:59`);
      args.push(start, '--');
      const result = await repo.git.run(args);
      if (result.code !== 0) {
        skipped.push({ path: dir, name: path.basename(dir), message: lastLine(result.stderr) || 'git log failed' });
        continue;
      }
      for (const record of result.stdout.split(RECORD)) {
        const [sha, short, name, email, date, subject] = record.replace(/^\n/, '').split(FIELD);
        if (sha && date) commits.push({ repository: dir, repositoryName: path.basename(dir), sha, short, author: name, email, date, subject: subject ?? '' });
      }
    }
    commits.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    return { commits: commits.slice(0, max), total: commits.length, skipped };
  }
}

function describeState(item) {
  const parts = [item.branch ? `On ${item.branch}` : 'Detached HEAD'];
  const changes = item.changes.staged + item.changes.unstaged + item.changes.untracked;
  if (changes) parts.push(`${changes} uncommitted change${changes === 1 ? '' : 's'}`);
  if (item.ahead) parts.push(`${item.ahead} to push`);
  if (item.behind) parts.push(`${item.behind} to pull`);
  if (item.operation) parts.push(`${item.operation} in progress`);
  return `${parts.join(', ')}.`;
}
