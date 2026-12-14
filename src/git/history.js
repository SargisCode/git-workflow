import { UsageError } from '../utils/errors.js';
import { parseNameStatus } from './status.js';

const FIELD = '\x1f';
const RECORD = '\x1e';
const LOG_FORMAT = ['%H', '%h', '%P', '%an', '%ae', '%at', '%D', '%s'].join(FIELD);
const SHOW_FORMAT = ['%H', '%h', '%P', '%an', '%ae', '%at', '%cn', '%ct', '%D', '%B'].join(FIELD);
const SHA = /^[0-9a-f]{4,64}$/i;
const DIFF_LIMIT = 512 * 1024;
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const PUBLISHED_LIMIT = 1000;

function parseRefs(text) {
  return text
    .split(', ')
    .filter(Boolean)
    .map((ref) => {
      if (ref.startsWith('HEAD -> ')) return { kind: 'head', name: ref.slice(8) };
      if (ref === 'HEAD') return { kind: 'head', name: null };
      if (ref.startsWith('tag: ')) return { kind: 'tag', name: ref.slice(5) };
      return { kind: ref.includes('/') ? 'remote' : 'branch', name: ref };
    });
}

function requireSha(sha) {
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new UsageError('Choose a commit.');
  return sha;
}

export class HistoryService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async log({ ref = 'HEAD', skip = 0, limit = 100, path = null } = {}) {
    if (!(await this.#repo.headCommit())) return { commits: [], more: false };
    if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new UsageError('Choose a branch or commit.');
    const count = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const args = ['log', `--format=${LOG_FORMAT}${RECORD}`, `--skip=${Math.max(Number(skip) || 0, 0)}`, `-n${count + 1}`, ref, '--'];
    if (path) args.push(`:(top,literal)${path}`);
    const out = await this.#git.output(args, { trim: false });
    const commits = out
      .split(RECORD)
      .map((record) => record.replace(/^\n/, ''))
      .filter(Boolean)
      .map((record) => {
        const [sha, short, parents, author, email, date, refs, subject] = record.split(FIELD);
        return {
          sha,
          short,
          parents: parents.split(' ').filter(Boolean),
          author,
          email,
          date: Number(date),
          refs: parseRefs(refs),
          subject,
        };
      });
    const page = commits.slice(0, count);
    if (ref !== 'HEAD' && page.length) {
      const unique = await this.#git.run(['rev-list', '--max-count=10000', ref, '^HEAD', '--']);
      const own = new Set(unique.code === 0 ? unique.stdout.split('\n').filter(Boolean) : []);
      for (const commit of page) commit.onCurrent = !own.has(commit.sha);
    }
    return { commits: page, more: commits.length > count };
  }

  async publishedCommits(shas) {
    if (!Array.isArray(shas) || shas.some((sha) => typeof sha !== 'string' || !FULL_SHA.test(sha))) throw new UsageError('Pass full commit IDs.');
    const unique = [...new Set(shas.map((sha) => sha.toLowerCase()))];
    if (unique.length > PUBLISHED_LIMIT) throw new UsageError(`Check at most ${PUBLISHED_LIMIT} commits at once.`);
    if (unique.length === 0) return { published: [], unpublished: [] };
    const local = await this.#git.output(['rev-list', '--stdin', '--not', '--remotes'], { input: `${unique.join('\n')}\n`, trim: false });
    const notOnRemote = new Set(local.split('\n').filter(Boolean));
    const published = [];
    const unpublished = [];
    for (const sha of unique) {
      if (notOnRemote.has(sha)) {
        unpublished.push(sha);
        continue;
      }
      const refs = await this.#git.output(['for-each-ref', '--format=%(refname:short)%00%(symref)', '--contains', sha, 'refs/remotes'], { trim: false });
      const remoteBranches = refs
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('\0'))
        .filter(([, symref]) => !symref)
        .map(([name]) => name);
      published.push({ sha, remoteBranches });
    }
    return { published, unpublished };
  }

  async show(sha) {
    requireSha(sha);
    const out = await this.#git.output(['show', '-s', `--format=${SHOW_FORMAT}`, sha, '--'], { trim: false });
    const [full, short, parents, author, email, date, committer, committed, refs, body] = out.split(FIELD);
    const parentList = parents.split(' ').filter(Boolean);
    const files = await this.#git.output(
      ['diff-tree', '-r', '-z', '-M', '--name-status', '--no-commit-id', '--root', ...(parentList.length > 1 ? ['-m', '--first-parent'] : []), full],
      { encoding: 'buffer' },
    );
    return {
      sha: full,
      short,
      parents: parentList,
      author,
      email,
      date: Number(date),
      committer,
      committed: Number(committed),
      refs: parseRefs(refs),
      message: body.replace(/\n+$/, ''),
      files: parseNameStatus(files).map((file) => ({
        status: file.status,
        path: file.path.text,
        original: file.originalPath?.text ?? null,
      })),
    };
  }

  async diff(sha, path = null, { ignoreWhitespace = false } = {}) {
    requireSha(sha);
    const args = ['show', '--format=', '-M', ...(ignoreWhitespace ? ['-w'] : []), '--diff-merges=first-parent', sha, '--'];
    if (path) args.push(`:(top,literal)${path}`);
    const text = await this.#git.output(args, { trim: false });
    return text.length > DIFF_LIMIT ? { text: text.slice(0, DIFF_LIMIT), truncated: true } : { text, truncated: false };
  }
}
