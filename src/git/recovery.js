import { UsageError } from '../utils/errors.js';

const FIELD = '\x1f';
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const BACKUP = /-backup-\d{8}-\d{6}$/;
const LIMIT = 200;
const STASH_SUBJECT = /^(WIP on|On) [^:]+: /;

export class RecoveryService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #describe(shas) {
    if (!shas.length) return [];
    const out = await this.#git.output(['log', '--no-walk=unsorted', `--format=%H${FIELD}%h${FIELD}%P${FIELD}%s${FIELD}%an${FIELD}%ct`, '--stdin'], { input: `${shas.join('\n')}\n`, trim: false });
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, short, parents, subject, author, date] = line.split(FIELD);
        return { sha, short, parents: parents.split(' ').filter(Boolean), subject, author, date: Number(date) };
      });
  }

  async #backups() {
    const out = await this.#git.output(['for-each-ref', `--format=%(refname:short)${FIELD}%(objectname)`, 'refs/heads'], { trim: false });
    const entries = out
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(FIELD))
      .filter(([name]) => BACKUP.test(name));
    const details = new Map((await this.#describe(entries.map(([, sha]) => sha))).map((commit) => [commit.sha, commit]));
    return entries.map(([name, sha]) => ({ name, ...details.get(sha) })).sort((a, b) => b.date - a.date);
  }

  async #unreachable() {
    const result = await this.#git.run(['fsck', '--unreachable', '--no-reflogs', '--no-progress', '--connectivity-only']);
    if (result.code !== 0 && !result.stdout) throw new UsageError(`Git could not search for lost commits: ${result.stderr.trim().split('\n').pop()}`);
    const shas = result.stdout
      .split('\n')
      .map((line) => /^unreachable commit ([0-9a-f]+)$/.exec(line.trim())?.[1])
      .filter(Boolean);
    const commits = await this.#describe(shas);
    const stashParts = new Set();
    for (const commit of commits) if (STASH_SUBJECT.test(commit.subject) && commit.parents.length >= 2) for (const parent of commit.parents.slice(1)) stashParts.add(parent);
    const parentsOfLost = new Set(commits.flatMap((commit) => commit.parents));
    const stashes = [];
    const tips = [];
    for (const commit of commits) {
      if (stashParts.has(commit.sha)) continue;
      if (STASH_SUBJECT.test(commit.subject) && commit.parents.length >= 2) stashes.push(commit);
      else if (!parentsOfLost.has(commit.sha)) tips.push(commit);
    }
    const byDate = (a, b) => b.date - a.date;
    return { stashes: stashes.sort(byDate).slice(0, LIMIT), commits: tips.sort(byDate).slice(0, LIMIT) };
  }

  async list() {
    const backups = await this.#backups();
    const { stashes, commits } = await this.#unreachable();
    return { backups, stashes, commits };
  }

  async restoreStash({ sha, message = null } = {}) {
    if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new UsageError('Choose a stash to restore.');
    const [commit] = await this.#describe([sha]);
    if (!commit || commit.parents.length < 2 || !STASH_SUBJECT.test(commit.subject)) throw new UsageError('That commit is not a stash.');
    const text = typeof message === 'string' && message.trim() ? message.trim() : commit.subject;
    if (text.includes('\0') || text.length > 500) throw new UsageError('Use a shorter stash message.');
    await this.#git.output(['stash', 'store', '-m', text, sha]);
    return commit;
  }
}
