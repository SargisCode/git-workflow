import { readFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

const FIELD = '\x1f';
const RECORD = '\x1e';
const ENTRY_FORMAT = ['%H', '%h', '%gd', '%gs', '%s'].join(FIELD);
const ZERO = /^0+$/;
const SELECTOR = /@\{(\d+)\}$/;
const MAX_PAGE = 500;
const LEAVING_LIMIT = 200;

export function parseReflogSubject(text) {
  const match = /^([^:]+):\s?(.*)$/s.exec(text ?? '');
  if (!match) return { action: text ?? '', message: '' };
  return { action: match[1].trim(), message: match[2].trim() };
}

function parseRecords(text) {
  return text
    .split(RECORD)
    .map((record) => record.replace(/^\n/, ''))
    .filter(Boolean);
}

export class ReflogService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async refs() {
    const branches = (await this.#git.output(['for-each-ref', '--format=%(refname)', 'refs/heads'], { trim: false })).split('\n').filter(Boolean);
    const refs = [];
    for (const ref of ['HEAD', ...branches]) {
      if ((await this.#git.run(['reflog', 'exists', ref])).code === 0) refs.push(ref);
    }
    return refs;
  }

  async #requireRef(ref) {
    if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new UsageError('Choose HEAD or a local branch.');
    if (ref !== 'HEAD' && !ref.startsWith('refs/heads/')) throw new UsageError('Choose HEAD or a local branch.');
    if ((await this.#git.run(['reflog', 'exists', ref])).code !== 0) throw new UsageError(`"${ref.replace(/^refs\/heads\//, '')}" has no reflog.`, { hint: 'Git keeps a reflog only for references that moved since logging was turned on (core.logAllRefUpdates).' });
    return ref;
  }

  async entries({ ref = 'HEAD', skip = 0, limit = 100 } = {}) {
    await this.#requireRef(ref);
    const count = Math.min(Math.max(Number(limit) || 100, 1), MAX_PAGE);
    const offset = Math.max(Number(skip) || 0, 0);
    const range = [`--skip=${offset}`, `-n${count + 1}`, ref, '--'];
    const [described, timed] = await Promise.all([
      this.#git.output(['log', '-g', `--format=${ENTRY_FORMAT}${RECORD}`, ...range], { trim: false }),
      this.#git.output(['log', '-g', '--date=unix', `--format=%gd${RECORD}`, ...range], { trim: false }),
    ]);
    const times = parseRecords(timed).map((selector) => Number(SELECTOR.exec(selector.trim())?.[1] ?? 0));
    const all = parseRecords(described).map((record, position) => {
      const [sha, short, selector, subject, commitSubject] = record.split(FIELD);
      const index = Number(SELECTOR.exec(selector)?.[1] ?? -1);
      return { index, selector, sha, short, ...parseReflogSubject(subject), subject, commitSubject, date: times[position] ?? null };
    });
    const entries = all.slice(0, count);
    const hidden = offset === 0 ? await this.#missingCommits(ref) : null;
    return { ref, entries, more: all.length > count, hidden };
  }

  async #missingCommits(ref) {
    const file = ref === 'HEAD' ? path.join(this.#repo.gitDir, 'logs', 'HEAD') : path.join(this.#repo.commonDir, 'logs', ...ref.split('/'));
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    const targets = text
      .split('\n')
      .map((line) => line.split(' ')[1])
      .filter((sha) => sha && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) && !ZERO.test(sha));
    if (!targets.length) return 0;
    const unique = [...new Set(targets)];
    const out = await this.#git.output(['cat-file', '--batch-check=%(objectname)'], { input: `${unique.join('\n')}\n`, trim: false });
    const missing = new Set(out.split('\n').filter((line) => line.endsWith(' missing')).map((line) => line.split(' ')[0]));
    return targets.filter((sha) => missing.has(sha)).length;
  }

  async resetPreview(sha) {
    const target = await this.#commit(sha);
    const branch = await this.#repo.currentBranch();
    const head = await this.#repo.headCommit();
    if (!head) throw new UsageError('There is no commit yet, so there is nothing to reset.');
    const leavingText = await this.#git.output(['rev-list', `--max-count=${LEAVING_LIMIT + 1}`, '--format=%h%x1f%s', 'HEAD', `^${target.sha}`, '--'], { trim: false });
    const leaving = [];
    const lines = leavingText.split('\n').filter(Boolean);
    for (let i = 0; i < lines.length; i += 2) {
      const sha = lines[i].replace(/^commit /, '');
      const [short, subject] = (lines[i + 1] ?? '').split(FIELD);
      leaving.push({ sha, short, subject });
    }
    const truncated = leaving.length > LEAVING_LIMIT;
    const shown = leaving.slice(0, LEAVING_LIMIT);
    const exclusive = await this.#git.output(['rev-list', 'HEAD', `^${target.sha}`, '--not', ...(branch ? [`--exclude=${branch}`] : []), '--branches', '--tags', '--remotes', '--'], { trim: false });
    const onlyHere = new Set(exclusive.split('\n').filter(Boolean));
    const { published } = await this.#repo.history.publishedCommits(shown.map((commit) => commit.sha));
    const remoteOf = new Map(published.map((entry) => [entry.sha, entry.remoteBranches]));
    const arriving = Number(await this.#git.output(['rev-list', '--count', target.sha, '^HEAD', '--']));
    const changes = { tracked: 0, untracked: 0 };
    for (const entry of await this.#repo.index.status()) changes[entry.kind === 'untracked' ? 'untracked' : 'tracked'] += 1;
    return {
      branch,
      head,
      target,
      leaving: shown.map((commit) => ({ ...commit, onlyHere: onlyHere.has(commit.sha), published: remoteOf.has(commit.sha), remoteBranches: remoteOf.get(commit.sha) ?? [] })),
      truncated,
      arriving,
      changes,
    };
  }

  async #commit(sha) {
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha)) throw new UsageError('Choose a reflog entry.');
    const result = await this.#git.run(['log', '-1', `--format=%H${FIELD}%h${FIELD}%s`, `${sha}^{commit}`, '--']);
    if (result.code !== 0) throw new UsageError('Git no longer has this commit, so it cannot be restored.', { hint: 'Its objects were removed, usually by "git gc" after the reflog entry expired.' });
    const [full, short, subject] = result.stdout.trim().split(FIELD);
    return { sha: full, short, subject };
  }
}
