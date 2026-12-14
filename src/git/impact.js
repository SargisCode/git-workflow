import { UsageError } from '../utils/errors.js';

const LIST = 50;
const FIELD = '\x1f';

function nul(text) {
  return text.split('\0').filter(Boolean);
}

export class ImpactService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #commit(rev) {
    if (typeof rev !== 'string' || !rev || rev.startsWith('-')) throw new UsageError('Choose a commit.');
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]);
    if (result.code !== 0) throw new UsageError(`“${rev}” is not a commit in this repository.`);
    return result.stdout.trim();
  }

  async #commits(range) {
    const count = Number((await this.#git.output(['rev-list', '--count', ...range, '--'])) || 0);
    if (!count) return { commits: [], total: 0 };
    const out = await this.#git.output(['log', `--format=%H${FIELD}%h${FIELD}%s${FIELD}%an${FIELD}%at`, `-n${LIST}`, ...range, '--'], { trim: false });
    const commits = out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, short, subject, author, date] = line.split(FIELD);
        return { sha, short, subject, author, date: Number(date) };
      });
    if (commits.length) {
      const local = await this.#git.output(['rev-list', '--stdin', '--not', '--remotes'], { input: `${commits.map((commit) => commit.sha).join('\n')}\n`, trim: false });
      const unpublished = new Set(local.split('\n').filter(Boolean));
      for (const commit of commits) commit.published = !unpublished.has(commit.sha);
    }
    return { commits, total: count };
  }

  async #changes(paths = []) {
    const spec = paths.map((path) => `:(top,literal)${path}`);
    const head = await this.#repo.headCommit();
    const unstaged = nul(await this.#git.output(['diff', '--name-only', '-z', '--no-renames', '--', ...spec], { trim: false }));
    const staged = head ? nul(await this.#git.output(['diff', '--cached', '--name-only', '-z', '--no-renames', '--', ...spec], { trim: false })) : nul(await this.#git.output(['ls-files', '-z', '--', ...spec], { trim: false }));
    const untracked = nul(await this.#git.output(['ls-files', '--others', '--exclude-standard', '-z', '--', ...spec], { trim: false }));
    return { unstaged, staged, untracked };
  }

  async #othersThan(excluded) {
    const refs = (await this.#git.output(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])).split('\n').filter(Boolean);
    return refs.filter((ref) => !excluded.includes(ref) && !ref.endsWith('/HEAD')).map((ref) => `^${ref}`);
  }

  async preview({ action, ...request } = {}) {
    const branch = await this.#repo.currentBranch();
    switch (action) {
      case 'reset': {
        const target = await this.#commit(request.sha);
        const mode = ['soft', 'mixed', 'hard'].includes(request.mode) ? request.mode : 'mixed';
        const leaving = await this.#commits([`${target}..HEAD`]);
        const changes = mode === 'hard' ? await this.#changes() : null;
        return {
          action,
          branch,
          ...leaving,
          lost: changes ? [...new Set([...changes.staged, ...changes.unstaged])].map((path) => ({ path, what: 'uncommitted changes' })) : [],
          kept: changes ? changes.untracked.length : 0,
          recover: leaving.total ? 'The commits stay reachable through the reflog and the Recovery Center for a while (90 days by default).' : null,
        };
      }
      case 'undoLastCommit': {
        const head = await this.#repo.headCommit();
        if (!head) throw new UsageError('There is no commit to undo.');
        return { action, branch, ...(await this.#commits(['-n1', head])), lost: [], recover: 'Its changes stay staged, and the commit stays reachable through the reflog.' };
      }
      case 'discard': {
        if (!Array.isArray(request.paths) || !request.paths.length || request.paths.some((path) => typeof path !== 'string' || !path)) throw new UsageError('Choose files.');
        const changes = await this.#changes(request.paths);
        return {
          action,
          branch,
          commits: [],
          total: 0,
          lost: changes.unstaged.map((path) => ({ path, what: 'unstaged changes' })),
          trashed: changes.untracked,
          keptStaged: changes.staged.filter((path) => !changes.unstaged.includes(path)),
          recover: changes.untracked.length ? 'New files go to the Trash, so they can be put back from there.' : null,
        };
      }
      case 'deleteBranch': {
        const name = request.name;
        if (typeof name !== 'string' || !name || name.startsWith('-')) throw new UsageError('Choose a branch.');
        const ref = `refs/heads/${name}`;
        if ((await this.#git.run(['show-ref', '--verify', '--quiet', ref])).code !== 0) throw new UsageError(`There is no branch “${name}”.`);
        const only = await this.#commits([ref, ...(await this.#othersThan([ref]))]);
        return { action, branch, ...only, lost: [], recover: only.total ? 'These commits are on no other branch or tag. Right after deleting, they can still be brought back from the Recovery Center.' : null };
      }
      case 'deleteRemoteBranch': {
        const name = request.name;
        if (typeof name !== 'string' || !name || name.startsWith('-')) throw new UsageError('Choose a branch.');
        const ref = `refs/remotes/${name}`;
        if ((await this.#git.run(['show-ref', '--verify', '--quiet', ref])).code !== 0) throw new UsageError(`There is no remote branch “${name}”.`);
        const only = await this.#commits([ref, ...(await this.#othersThan([ref]))]);
        return { action, branch, ...only, lost: [], recover: only.total ? 'These commits are on no other branch or tag here, so after deleting they exist only in copies other people already have.' : null };
      }
      case 'stashDrop': {
        const ref = request.ref;
        if (typeof ref !== 'string' || !/^stash@\{\d+\}$/.test(ref)) throw new UsageError('Choose a stash.');
        const sha = await this.#commit(ref);
        const files = nul(await this.#git.output(['diff', '--name-only', '-z', '--no-renames', `${sha}^1`, sha, '--'], { trim: false }));
        const untracked = (await this.#git.run(['rev-parse', '--verify', '--quiet', `${sha}^3`])).code === 0 ? nul(await this.#git.output(['ls-tree', '-r', '--name-only', '-z', `${sha}^3`], { trim: false })) : [];
        return {
          action,
          branch,
          commits: [],
          total: 0,
          lost: [...files.map((path) => ({ path, what: 'stashed changes' })), ...untracked.map((path) => ({ path, what: 'stashed new file' }))],
          recover: 'A dropped stash can be found again in the Recovery Center until Git cleans it up.',
        };
      }
      case 'forcePush': {
        if (!branch) throw new UsageError('Switch to a branch first.');
        const upstream = await this.#git.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
        if (upstream.code !== 0) throw new UsageError('This branch is not published yet.');
        const name = upstream.stdout.trim();
        const replaced = await this.#commits([`HEAD..${name}`]);
        const added = Number(await this.#git.output(['rev-list', '--count', `${name}..HEAD`, '--']));
        return { action, branch, upstream: name, ...replaced, added, lost: [], recover: replaced.total ? `These commits are removed from ${name}. Your local copy of them stays reachable through the Recovery Center, and anyone who already fetched them keeps theirs.` : null };
      }
      case 'abortOperation': {
        const operation = this.#repo.operationInProgress();
        if (!operation) throw new UsageError('No merge, rebase, cherry-pick or revert is in progress.');
        const changes = await this.#changes();
        const unmerged = nul(await this.#git.output(['diff', '--name-only', '--diff-filter=U', '-z'], { trim: false }));
        const touched = [...new Set([...changes.staged, ...changes.unstaged])];
        return { action, branch, operation, commits: [], total: 0, lost: touched.map((path) => ({ path, what: unmerged.includes(path) ? 'conflict resolution in progress' : `changes from the ${operation}` })), recover: null };
      }
      default:
        throw new UsageError('Unknown action to preview.');
    }
  }
}
