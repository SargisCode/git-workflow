import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { StagingDirectory, worktreeId } from '../staging/directory.js';
import { UsageError, WorkflowError } from '../utils/errors.js';

const METHODS = new Set(['remove', 'trash', 'stash', 'force']);
const CHANGE_LIMIT = 500;

function real(dir) {
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function parseWorktreeList(text, separator) {
  const worktrees = [];
  let current = null;
  for (const line of text.split(separator)) {
    if (!line) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    const space = line.indexOf(' ');
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? '' : line.slice(space + 1);
    if (key === 'worktree') {
      if (current) worktrees.push(current);
      current = { path: path.resolve(value), head: null, branch: null, detached: false, bare: false, locked: null, prunable: null };
    } else if (current) {
      if (key === 'HEAD') current.head = value;
      else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
      else if (key === 'detached') current.detached = true;
      else if (key === 'bare') current.bare = true;
      else if (key === 'locked') current.locked = value || 'locked';
      else if (key === 'prunable') current.prunable = value || 'its folder is missing';
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

function statusEntries(text) {
  const entries = [];
  const parts = text.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const record = parts[i];
    if (!record) continue;
    entries.push({ code: record.slice(0, 2), path: record.slice(3) });
    if (record[0] === 'R' || record[0] === 'C') i += 1;
  }
  return entries;
}

export class WorktreeService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async list() {
    let result = await this.#git.run(['worktree', 'list', '--porcelain', '-z']);
    let separator = '\0';
    if (result.code !== 0) {
      result = await this.#git.run(['worktree', 'list', '--porcelain']);
      separator = '\n';
    }
    if (result.code !== 0) throw new WorkflowError(`Could not list worktrees: ${result.stderr.trim()}`);
    const here = real(this.#repo.root);
    return parseWorktreeList(result.stdout, separator).map((entry, index) => ({
      ...entry,
      main: index === 0,
      current: real(entry.path) === here,
      exists: existsSync(entry.path),
    }));
  }

  async #find(target) {
    if (typeof target !== 'string' || !path.isAbsolute(target)) throw new UsageError('Choose a worktree from the list.');
    const wanted = real(target);
    const entry = (await this.list()).find((item) => item.path === path.resolve(target) || real(item.path) === wanted);
    if (!entry) throw new UsageError(`${target} is not a worktree of this repository.`);
    return entry;
  }

  async #requireBranchName(name) {
    if (typeof name !== 'string' || !name || name.startsWith('-') || (await this.#git.run(['check-ref-format', '--branch', name])).code !== 0) {
      throw new UsageError(`"${name}" is not a valid branch name.`);
    }
    return name;
  }

  async #requireCommit(ref) {
    if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new UsageError('Choose what the worktree starts from.');
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
    if (result.code !== 0) throw new UsageError(`"${ref}" is not a commit or branch.`);
    return result.stdout.trim();
  }

  #requireNewFolder(target) {
    if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) throw new UsageError('Choose a folder for the worktree.');
    const resolved = path.resolve(target);
    if (existsSync(resolved)) {
      if (!statSync(resolved).isDirectory() || readdirSync(resolved).length) throw new UsageError(`${resolved} already exists and is not an empty folder.`);
    }
    const root = real(this.#repo.root);
    const parent = real(path.dirname(resolved));
    const inside = path.join(parent, path.basename(resolved));
    if (inside === root || inside.startsWith(`${root}${path.sep}`)) throw new UsageError('Put the worktree outside this repository’s folder.', { hint: 'A worktree inside the repository would show up as untracked files.' });
    return resolved;
  }

  async create({ path: target, mode, branch, base } = {}) {
    const folder = this.#requireNewFolder(target);
    const worktrees = await this.list();
    let args;
    if (mode === 'existing') {
      await this.#requireBranchName(branch);
      if ((await this.#git.run(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code !== 0) throw new UsageError(`There is no local branch "${branch}".`);
      const busy = worktrees.find((entry) => entry.branch === branch);
      if (busy) throw new UsageError(`"${branch}" is already checked out in ${busy.path}.`, { hint: 'A branch can be checked out in one worktree at a time. Create a new branch from it, or check it out detached.' });
      args = ['worktree', 'add', '--', folder, branch];
    } else if (mode === 'new') {
      await this.#requireBranchName(branch);
      if ((await this.#git.run(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0) throw new UsageError(`A branch named "${branch}" already exists.`);
      const start = await this.#requireCommit(base);
      args = ['worktree', 'add', '-b', branch, '--', folder, start];
    } else if (mode === 'detached') {
      const start = await this.#requireCommit(base);
      args = ['worktree', 'add', '--detach', '--', folder, start];
    } else {
      throw new UsageError('Choose an existing branch, a new branch, or a detached commit.');
    }
    const result = await this.#git.run(args);
    if (result.code !== 0) throw new WorkflowError(`Could not create the worktree: ${result.stderr.trim()}`);
    return (await this.list()).find((entry) => entry.path === folder || real(entry.path) === real(folder)) ?? { path: folder };
  }

  #guard(entry) {
    if (entry.main) throw new UsageError('The main worktree cannot be removed.', { hint: 'It holds the repository itself.' });
    if (entry.current) throw new UsageError('This is the worktree you have open.', { hint: 'Open another worktree first, then remove this one from there.' });
    if (entry.locked) throw new UsageError(`This worktree is locked: ${entry.locked}.`, { hint: 'Unlock it with "git worktree unlock" if it is safe to remove.' });
  }

  #staging(entry) {
    const dir = new StagingDirectory(path.join(StagingDirectory.baseFor(this.#repo), worktreeId(this.#repo.commonDir, real(entry.path))));
    return { dir, areas: dir.areas() };
  }

  async removePreview({ path: target } = {}) {
    const entry = await this.#find(target);
    this.#guard(entry);
    const staging = this.#staging(entry).areas;
    if (!entry.exists) return { ...entry, changes: [], total: 0, ignored: 0, staging, fingerprint: 'missing' };
    const git = this.#git.at(entry.path);
    const status = await git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']);
    if (status.code !== 0) throw new WorkflowError(`Could not read the worktree’s changes: ${status.stderr.trim()}`);
    const all = statusEntries(status.stdout);
    const ignored = all.filter((item) => item.code === '!!');
    const changes = all.filter((item) => item.code !== '!!');
    const fingerprint = createHash('sha256').update(status.stdout).update(entry.head ?? '').digest('hex');
    return { ...entry, changes: changes.slice(0, CHANGE_LIMIT), total: changes.length, ignored: ignored.length, ignoredSample: ignored.slice(0, 20).map((item) => item.path), staging, fingerprint };
  }

  async remove({ path: target, method = 'remove', fingerprint, trash } = {}) {
    if (!METHODS.has(method)) throw new UsageError('Choose how to remove the worktree.');
    const preview = await this.removePreview({ path: target });
    if (preview.fingerprint !== fingerprint) {
      throw new WorkflowError('The worktree changed since it was shown, so nothing was removed.', { hint: 'Review its changes again.' });
    }
    const folder = preview.path;
    let stash = null;
    if (method === 'remove' && preview.total > 0) {
      throw new UsageError('This worktree has uncommitted changes.', { hint: 'Stash them first, move the folder to the Trash, or remove it by force.' });
    }
    if (method === 'trash') {
      if (typeof trash !== 'function') throw new WorkflowError('Moving folders to the Trash is not available here, so nothing was removed.');
      if (preview.exists) {
        try {
          await trash(folder);
        } catch (error) {
          throw new WorkflowError(`The worktree could not be moved to the Trash: ${error.message}. Nothing was removed.`);
        }
      }
    }
    if (method === 'stash' && preview.total > 0) {
      const message = `git-workflow: backup of worktree ${folder}${preview.branch ? ` (${preview.branch})` : ''}`;
      const saved = await this.#git.at(folder).run(['stash', 'push', '--include-untracked', '-m', message]);
      if (saved.code !== 0) throw new WorkflowError(`Could not stash the worktree’s changes: ${saved.stderr.trim()}. Nothing was removed.`);
      stash = message;
    }
    const args = ['worktree', 'remove', ...(method === 'force' ? ['--force'] : []), '--', folder];
    const result = await this.#git.run(args);
    if (result.code !== 0) {
      const kept = stash ? ' Its changes were stashed first and are still in the stash list.' : method === 'trash' ? ' The folder is in the Trash.' : '';
      throw new WorkflowError(`Could not remove the worktree: ${result.stderr.trim()}.${kept}`);
    }
    const staging = this.#staging(preview);
    if (staging.dir.exists) rmSync(staging.dir.path, { recursive: true, force: true });
    return { path: folder, method, stash, staging: staging.areas };
  }

  async prunePreview() {
    const result = await this.#git.run(['worktree', 'prune', '--dry-run', '--verbose']);
    if (result.code !== 0) throw new WorkflowError(`Could not check for stale worktrees: ${result.stderr.trim()}`);
    return { stale: `${result.stdout}${result.stderr}`.split('\n').map((line) => line.trim()).filter(Boolean) };
  }

  async prune() {
    const result = await this.#git.run(['worktree', 'prune', '--verbose']);
    if (result.code !== 0) throw new WorkflowError(`Could not prune worktrees: ${result.stderr.trim()}`);
    return { pruned: `${result.stdout}${result.stderr}`.split('\n').map((line) => line.trim()).filter(Boolean) };
  }
}
