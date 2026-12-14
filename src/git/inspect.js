import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { UsageError } from '../utils/errors.js';
import { parseNameStatus } from './status.js';

const FIELD = '\x1f';
const RECORD = 0x1e;
const LOG_FORMAT = `%x1e${['%H', '%h', '%P', '%an', '%ae', '%at', '%s'].join('%x1f')}`;
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const DIFF_LIMIT = 512 * 1024;
const BLAME_LINES = 20000;
const BLAME_BYTES = 4 * 1024 * 1024;
const COMPARE_FILES = 3000;
const MODES = new Set(['direct', 'branch']);

function requirePath(path) {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw new UsageError('Choose a file.');
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

function optionalPath(path) {
  if (path === undefined || path === null || path === '') return null;
  return requirePath(path).replace(/\/+$/, '') || null;
}

function requireFull(sha, what = 'commit') {
  if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new UsageError(`Choose a ${what}.`);
  return sha;
}

function literal(path) {
  return `:(top,literal)${path}`;
}

export function unquotePath(text) {
  if (!text.startsWith('"') || !text.endsWith('"')) return text;
  const bytes = [];
  const body = text.slice(1, -1);
  const simple = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '\\': 92, '"': 34 };
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'));
      continue;
    }
    const next = body[i + 1];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function truncateDiff(text) {
  return text.length > DIFF_LIMIT ? { text: text.slice(0, DIFF_LIMIT), truncated: true } : { text, truncated: false };
}

export class InspectService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #resolve(rev) {
    if (typeof rev !== 'string' || !rev.trim() || rev.startsWith('-') || /[\0-\x1f\x7f]/.test(rev) || rev.length > 255) throw new UsageError('Choose a branch, tag or commit.');
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev.trim()}^{commit}`]);
    const sha = result.stdout.trim();
    if (result.code !== 0 || !FULL_SHA.test(sha)) throw new UsageError(`“${rev.trim()}” is not a branch, tag or commit in this repository.`);
    const short = await this.#git.output(['rev-parse', '--short', sha]);
    return { rev: rev.trim(), sha, short };
  }

  async fileLog({ path, ref = 'HEAD', skip = 0, limit = 100 } = {}) {
    const file = requirePath(path);
    if (!(await this.#repo.headCommit())) return { path: file, commits: [], more: false };
    const start = await this.#resolve(ref);
    const count = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const offset = Math.max(Math.floor(Number(skip) || 0), 0);
    const out = await this.#git.output(['log', '--follow', '-M', `--format=${LOG_FORMAT}`, '--name-status', '-z', start.sha, '--', literal(file)], { encoding: 'buffer' });
    const records = [];
    let from = out.indexOf(RECORD);
    while (from !== -1) {
      const next = out.indexOf(RECORD, from + 1);
      records.push(out.subarray(from + 1, next === -1 ? out.length : next));
      from = next;
    }
    let known = file;
    const commits = records.map((record) => {
      const end = record.indexOf(0);
      const header = (end === -1 ? record : record.subarray(0, end)).toString('utf8');
      const [sha, short, parents, author, email, date, subject] = header.split(FIELD);
      let rest = end === -1 ? Buffer.alloc(0) : record.subarray(end + 1);
      if (rest[0] === 0x0a) rest = rest.subarray(1);
      const change = parseNameStatus(rest)[0] ?? null;
      const entry = {
        sha,
        short,
        parents: parents.split(' ').filter(Boolean),
        author,
        email,
        date: Number(date),
        subject,
        status: change?.status ?? null,
        path: change?.path.text ?? known,
        original: change?.originalPath?.text ?? null,
      };
      known = entry.original ?? entry.path;
      return entry;
    });
    return { path: file, ref: start.rev, commits: commits.slice(offset, offset + count), more: commits.length > offset + count };
  }

  async fileDiff({ sha, path, original = null, ignoreWhitespace = false }) {
    requireFull(sha);
    const paths = [requirePath(path), optionalPath(original)].filter(Boolean);
    const text = await this.#git.output(
      ['show', '--format=', '-M', ...(ignoreWhitespace ? ['-w'] : []), '--diff-merges=first-parent', sha, '--', ...paths.map(literal)],
      { trim: false },
    );
    return truncateDiff(text);
  }

  async blame({ path, rev = null, ignoreWhitespace = false, detectMoves = false } = {}) {
    const file = requirePath(path);
    const target = rev ? await this.#resolve(rev) : null;
    if (!target && !(await this.#repo.headCommit())) throw new UsageError('Blame needs at least one commit.');
    let bytes = 0;
    if (target) {
      const size = await this.#git.run(['cat-file', '-s', `${target.sha}:${file}`]);
      if (size.code !== 0) throw new UsageError(`${file} does not exist in ${target.short}.`);
      bytes = Number(size.stdout.trim());
    } else {
      bytes = await stat(join(this.#repo.root, file)).then((info) => info.size, () => 0);
    }
    if (bytes > BLAME_BYTES) throw new UsageError(`${file} is larger than 4 MB, which is too big to show line by line.`);
    const args = ['-c', 'core.quotePath=true', 'blame', '--porcelain', ...(ignoreWhitespace ? ['-w'] : []), ...(detectMoves ? ['-M', '-C'] : [])];
    if (target) args.push(target.sha);
    args.push('--', file);
    const result = await this.#git.run(args, { encoding: 'buffer' });
    if (result.code !== 0) {
      const message = result.stderr.toString('utf8').trim().split('\n').pop() ?? '';
      if (/no such path/i.test(message)) throw new UsageError(`${file} is not tracked by Git, so it has no history to blame.`);
      throw new UsageError(`Blame failed: ${message}`);
    }
    if (result.stdout.includes(0)) throw new UsageError(`${file} is a binary file, so it cannot be shown line by line.`);
    const text = result.stdout.toString('utf8').split('\n');
    const commits = {};
    const lines = [];
    let current = null;
    for (const row of text) {
      if (row.startsWith('\t')) {
        lines.push({ line: current.final, sha: current.sha, original: current.original, text: row.slice(1) });
        continue;
      }
      const head = /^([0-9a-f]{40,64}) (\d+) (\d+)/.exec(row);
      if (head) {
        current = { sha: head[1], original: Number(head[2]), final: Number(head[3]) };
        commits[head[1]] ??= { sha: head[1], short: head[1].slice(0, 7), uncommitted: /^0+$/.test(head[1]) };
        continue;
      }
      if (!current) continue;
      const space = row.indexOf(' ');
      const key = space === -1 ? row : row.slice(0, space);
      const value = space === -1 ? '' : row.slice(space + 1);
      const commit = commits[current.sha];
      if (key === 'author') commit.author = value;
      else if (key === 'author-mail') commit.email = value.replace(/^<|>$/g, '');
      else if (key === 'author-time') commit.date = Number(value);
      else if (key === 'summary') commit.summary = value;
      else if (key === 'filename') commit.path = unquotePath(value);
      else if (key === 'boundary') commit.boundary = true;
    }
    return { path: file, rev: target, lines: lines.slice(0, BLAME_LINES), commits, truncated: lines.length > BLAME_LINES };
  }

  async compare({ from, to, mode = 'direct', path = null } = {}) {
    if (!MODES.has(mode)) throw new UsageError('Choose how to compare.');
    const folder = optionalPath(path);
    const left = await this.#resolve(from);
    const right = await this.#resolve(to);
    let base = left.sha;
    if (mode === 'branch') {
      const found = await this.#git.run(['merge-base', left.sha, right.sha]);
      if (found.code !== 0) throw new UsageError(`${left.rev} and ${right.rev} have no common history.`);
      base = found.stdout.trim();
    }
    const counts = await this.#git.run(['rev-list', '--left-right', '--count', `${left.sha}...${right.sha}`]);
    const [behind, ahead] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [null, null];
    const out = await this.#git.output(['diff', '-z', '-M', '--name-status', base, right.sha, '--', ...(folder ? [literal(folder)] : [])], { encoding: 'buffer' });
    const files = parseNameStatus(out).map((file) => ({ status: file.status, path: file.path.text, original: file.originalPath?.text ?? null }));
    return {
      from: left,
      to: right,
      mode,
      base,
      path: folder,
      ahead,
      behind,
      files: files.slice(0, COMPARE_FILES),
      truncated: files.length > COMPARE_FILES,
      total: files.length,
    };
  }

  async compareDiff({ base, to, path, original = null, ignoreWhitespace = false }) {
    requireFull(base);
    requireFull(to);
    const paths = [requirePath(path), optionalPath(original)].filter(Boolean);
    const text = await this.#git.output(['diff', '-M', ...(ignoreWhitespace ? ['-w'] : []), base, to, '--', ...paths.map(literal)], { trim: false });
    return truncateDiff(text);
  }
}
