import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError, WorkflowError } from '../utils/errors.js';

export const SNAPSHOT_PREFIX = 'refs/git-workflow/snapshots/';
const FIELD = '\x1f';
const RECORD = '\x1e';
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const IDENTITY = { GIT_AUTHOR_NAME: 'git-workflow', GIT_AUTHOR_EMAIL: 'snapshots@git-workflow.invalid', GIT_COMMITTER_NAME: 'git-workflow', GIT_COMMITTER_EMAIL: 'snapshots@git-workflow.invalid' };
const ENABLED_KEY = 'git-workflow.snapshots';
const DAYS_KEY = 'git-workflow.snapshotDays';
export const DEFAULT_DAYS = 7;
export const MAX_SNAPSHOTS = 200;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

const REASONS = {
  autosave: 'Saved automatically',
  manual: 'Saved by you',
  discard: 'Before discarding changes',
  discardLines: 'Before discarding lines',
  reset: 'Before a reset',
  reflogReset: 'Before a reset from the reflog',
  clean: 'Before cleaning untracked files',
  switchBranch: 'Before switching branch',
  pull: 'Before pulling',
  pullFrom: 'Before pulling another branch',
  merge: 'Before a merge',
  rebase: 'Before a rebase',
  restore: 'Before restoring files',
  abortOperation: 'Before aborting',
  stashApply: 'Before applying a stash',
  stashPop: 'Before popping a stash',
};

export function describeReason(reason) {
  return REASONS[reason] ?? 'Saved';
}

function trailers(message) {
  const values = {};
  for (const line of message.split('\n')) {
    const match = /^([A-Za-z-]+): (.*)$/.exec(line);
    if (match) values[match[1].toLowerCase()] = match[2];
  }
  return values;
}

export class SnapshotService {
  #repo;
  #lastError = null;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  get lastError() {
    return this.#lastError;
  }

  async settings() {
    const enabled = (await this.#repo.configValue(ENABLED_KEY))?.toLowerCase() === 'true';
    const days = Number(await this.#repo.configValue(DAYS_KEY));
    return { enabled, days: Number.isInteger(days) && days > 0 ? days : DEFAULT_DAYS, max: MAX_SNAPSHOTS };
  }

  async configure({ enabled, days = null }) {
    if (typeof enabled !== 'boolean') throw new UsageError('Say whether snapshots are on or off.');
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) throw new UsageError('Keep snapshots for 1 to 365 days.');
    await this.#check(['config', '--local', ENABLED_KEY, enabled ? 'true' : 'false'], 'Could not save the snapshot setting');
    if (days !== null) await this.#check(['config', '--local', DAYS_KEY, String(days)], 'Could not save the snapshot setting');
    return this.settings();
  }

  async create({ reason = 'manual', force = false } = {}) {
    if (!REASONS[reason]) throw new UsageError(`Unknown snapshot reason "${reason}".`);
    if (!force && !(await this.settings()).enabled) return { created: false, why: 'off' };
    try {
      const result = await this.#create(reason);
      this.#lastError = null;
      return result;
    } catch (error) {
      this.#lastError = { message: error.message, at: Date.now(), reason };
      throw error;
    }
  }

  async createQuietly(reason) {
    try {
      return await this.create({ reason });
    } catch {
      return { created: false, why: 'error' };
    }
  }

  async #create(reason) {
    const head = await this.#repo.headCommit();
    if (!head) return { created: false, why: 'unborn' };
    const branch = await this.#repo.currentBranch();
    const directory = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-snapshot-'));
    try {
      const tempIndex = this.#copyIndex(directory);
      const temp = this.#git.withEnv({ GIT_INDEX_FILE: tempIndex, ...IDENTITY });
      const staged = await temp.run(['write-tree']);
      const indexTree = staged.code === 0 ? staged.stdout.trim() : null;
      const skipped = await this.#largeUntracked();
      const exclusions = skipped.map((file) => `:(exclude,literal,top)${file}`);
      const added = await temp.run(['add', '--all', '--', ':(top)', ...exclusions]);
      if (added.code !== 0) throw new WorkflowError(`Could not read the working tree for a snapshot: ${added.stderr.trim().split('\n').pop()}`);
      const tree = (await temp.output(['write-tree'])).trim();
      const headTree = (await this.#git.output(['rev-parse', `${head}^{tree}`])).trim();
      if (tree === headTree && (indexTree === null || indexTree === headTree)) return { created: false, why: 'clean' };
      const latest = (await this.list({ limit: 1 })).snapshots[0];
      if (latest && latest.tree === tree && latest.indexTree === (indexTree ?? latest.indexTree) && latest.base === head) return { created: false, why: 'unchanged', snapshot: latest };
      const message = [
        `Snapshot: ${describeReason(reason)}`,
        '',
        `Reason: ${reason}`,
        `Branch: ${branch ?? '(detached)'}`,
        `Worktree: ${this.#repo.root}`,
        ...(skipped.length ? [`Skipped: ${skipped.length}`] : []),
      ].join('\n');
      const parents = ['-p', head];
      if (indexTree) {
        const indexCommit = (await temp.output(['commit-tree', '--no-gpg-sign', indexTree, '-p', head, '-m', 'Snapshot: staged changes'])).trim();
        parents.push('-p', indexCommit);
      }
      const sha = (await temp.output(['commit-tree', '--no-gpg-sign', tree, ...parents, '-F', '-'], { input: message })).trim();
      const ref = await this.#freeRef();
      await this.#check(['update-ref', '-m', 'git-workflow snapshot', ref, sha, ''], 'Could not store the snapshot');
      await this.prune();
      return { created: true, snapshot: { sha, ref, reason, branch, skipped: skipped.length } };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  #copyIndex(directory) {
    const indexFile = path.join(this.#repo.gitDir, 'index');
    const tempIndex = path.join(directory, 'index');
    if (existsSync(indexFile)) {
      copyFileSync(indexFile, tempIndex);
      const stat = statSync(indexFile);
      utimesSync(tempIndex, stat.atime, stat.mtime);
    }
    return tempIndex;
  }

  async #largeUntracked() {
    const out = await this.#git.output(['ls-files', '-z', '--others', '--exclude-standard', '--full-name', '--', ':(top)'], { trim: false });
    const large = [];
    for (const file of out.split('\0').filter(Boolean)) {
      try {
        const stat = lstatSync(path.join(this.#repo.root, file));
        if (stat.isFile() && stat.size > MAX_FILE_BYTES) large.push(file);
      } catch {}
    }
    return large;
  }

  async #freeRef() {
    let stamp = Date.now();
    for (;;) {
      const ref = `${SNAPSHOT_PREFIX}${stamp}`;
      if ((await this.#git.run(['show-ref', '--verify', '--quiet', ref])).code !== 0) return ref;
      stamp += 1;
    }
  }

  async list({ limit = MAX_SNAPSHOTS, worktree = null } = {}) {
    const format = ['%(refname)', '%(objectname)', '%(tree)', '%(parent)', '%(committerdate:unix)', '%(contents)'].join(FIELD);
    const out = await this.#git.output(['for-each-ref', '--sort=-refname', `--format=${format}${RECORD}`, SNAPSHOT_PREFIX], { trim: false });
    const snapshots = [];
    for (const record of out.split(RECORD)) {
      const line = record.replace(/^\n/, '');
      if (!line) continue;
      const [ref, sha, tree, parentList, date, message] = line.split(FIELD);
      const [base, indexCommit] = parentList.trim().split(' ');
      const info = trailers(message);
      const entry = { ref, sha, tree, base, indexCommit: indexCommit ?? null, indexTree: null, date: Math.floor(Number(ref.slice(SNAPSHOT_PREFIX.length)) / 1000) || Number(date) || 0, reason: info.reason ?? 'manual', label: describeReason(info.reason), branch: info.branch ?? null, worktree: info.worktree ?? null, skipped: Number(info.skipped) || 0 };
      if (worktree && entry.worktree && entry.worktree !== worktree) continue;
      snapshots.push(entry);
      if (snapshots.length >= limit) break;
    }
    for (const entry of snapshots) {
      if (entry.indexCommit) entry.indexTree = (await this.#git.output(['rev-parse', `${entry.indexCommit}^{tree}`])).trim();
    }
    return { snapshots };
  }

  async details({ sha }) {
    const entry = await this.#find(sha);
    const changed = await this.#nameStatus(entry.base, entry.sha);
    const directory = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-snapshot-'));
    let differs;
    try {
      const temp = this.#git.withEnv({ GIT_INDEX_FILE: this.#copyIndex(directory) });
      await temp.run(['add', '--all', '--', ':(top)', ...(await this.#largeUntracked()).map((file) => `:(exclude,literal,top)${file}`)]);
      const now = (await temp.output(['write-tree'])).trim();
      differs = await this.#nameStatus(now, entry.sha);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    const differing = new Map(differs.map((file) => [file.path, file.status]));
    return {
      ...entry,
      files: changed.map((file) => ({ ...file, differsFromNow: differing.has(file.path) })),
      differsFromNow: differs.map((file) => file.path),
    };
  }

  async diff({ sha, path: file }) {
    const entry = await this.#find(sha);
    if (typeof file !== 'string' || !file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new UsageError('File paths must be relative to the repository root.');
    return { text: await this.#git.output(['--literal-pathspecs', 'diff', '--no-renames', entry.base, entry.sha, '--', file], { trim: false }) };
  }

  async remove({ sha }) {
    const entry = await this.#find(sha);
    await this.#check(['update-ref', '-d', entry.ref, entry.sha], 'Could not delete the snapshot');
    return { removed: 1 };
  }

  async removeAll() {
    const { snapshots } = await this.list();
    for (const entry of snapshots) await this.#check(['update-ref', '-d', entry.ref, entry.sha], 'Could not delete a snapshot');
    return { removed: snapshots.length };
  }

  async prune() {
    const { days, max } = await this.settings();
    const cutoff = Date.now() / 1000 - days * 86400;
    const { snapshots } = await this.list({ limit: Number.MAX_SAFE_INTEGER });
    let removed = 0;
    for (const [index, entry] of snapshots.entries()) {
      if (index < max && entry.date >= cutoff) continue;
      if (!entry.ref.startsWith(SNAPSHOT_PREFIX)) continue;
      await this.#check(['update-ref', '-d', entry.ref, entry.sha], 'Could not remove an old snapshot');
      removed += 1;
    }
    return { removed };
  }

  async #find(sha) {
    if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new UsageError('Choose a snapshot.');
    const entry = (await this.list({ limit: Number.MAX_SAFE_INTEGER })).snapshots.find((item) => item.sha === sha);
    if (!entry) throw new UsageError('That snapshot no longer exists.');
    return entry;
  }

  async #nameStatus(from, to) {
    const out = await this.#git.output(['diff', '--no-renames', '--name-status', '-z', from, to, '--'], { trim: false });
    const parts = out.split('\0');
    const files = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (!parts[i]) break;
      files.push({ status: parts[i][0], path: parts[i + 1] });
    }
    return files;
  }

  async #check(args, failure) {
    const result = await this.#git.run(args);
    const reason = result.stderr.trim() || `exit code ${result.code}`;
    if (result.code !== 0) throw new WorkflowError(`${failure}: ${reason}`);
    return result;
  }
}
