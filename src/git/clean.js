import { existsSync, lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { UsageError, WorkflowError } from '../utils/errors.js';

const WALK_LIMIT = 200_000;
const CONTENTS_LIMIT = 2000;

function splitZ(text) {
  return text.split('\0').filter(Boolean);
}

function isRepository(dir) {
  return existsSync(path.join(dir, '.git'));
}

function fingerprintOf(stat) {
  return `${stat.isDirectory() ? 'd' : stat.isSymbolicLink() ? 'l' : 'f'}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
}

function walk(dir) {
  const totals = { files: 0, dirs: 0, bytes: 0, newest: 0, repository: false, complete: true };
  const stack = [dir];
  let seen = 0;
  while (stack.length) {
    const current = stack.pop();
    let children;
    try {
      children = readdirSync(current, { withFileTypes: true });
    } catch {
      totals.complete = false;
      continue;
    }
    for (const child of children) {
      seen += 1;
      if (seen > WALK_LIMIT) {
        totals.complete = false;
        return totals;
      }
      const full = path.join(current, child.name);
      if (child.name === '.git') totals.repository = true;
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        totals.complete = false;
        continue;
      }
      totals.newest = Math.max(totals.newest, Math.trunc(stat.mtimeMs));
      if (child.isDirectory()) {
        totals.dirs += 1;
        stack.push(full);
      } else {
        totals.files += 1;
        totals.bytes += stat.size;
      }
    }
  }
  return totals;
}

export class CleanService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  #absolute(relative) {
    const full = path.join(this.#repo.root, ...relative.split('/'));
    const back = path.relative(this.#repo.root, full);
    if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new UsageError(`"${relative}" is outside the repository.`);
    return full;
  }

  async #list(args) {
    return splitZ(await this.#git.output(['ls-files', '-z', '--others', '--exclude-standard', ...args], { trim: false }));
  }

  async preview() {
    const untracked = await this.#list(['--directory']);
    const ignored = await this.#list(['--ignored', '--directory']);
    const result = { untracked: [], ignored: [], protected: [], unchecked: [] };
    for (const item of untracked) await this.#add(item, 'untracked', result, ignored);
    for (const item of ignored) await this.#add(item, 'ignored', result, []);
    const order = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    for (const key of Object.keys(result)) result[key].sort(order);
    return result;
  }

  async #add(item, category, result, ignored) {
    const isDir = item.endsWith('/');
    const relative = isDir ? item.slice(0, -1) : item;
    const full = this.#absolute(relative);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return;
    }
    if (!isDir || !stat.isDirectory()) {
      result[category].push({ path: relative, kind: stat.isSymbolicLink() ? 'link' : 'file', category, files: 1, bytes: stat.size, fingerprint: fingerprintOf(stat) });
      return;
    }
    if (isRepository(full)) {
      result.protected.push({ path: relative, kind: 'repository', category });
      return;
    }
    if (category === 'untracked' && ignored.some((entry) => entry.startsWith(item))) {
      for (const inner of await this.#list(['--', `:(top,literal)${item}`])) await this.#add(inner, category, result, []);
      return;
    }
    const totals = walk(full);
    if (!totals.complete) {
      result.unchecked.push({ path: relative, kind: 'directory', category });
      return;
    }
    if (totals.repository) {
      for (const child of readdirSync(full, { withFileTypes: true })) {
        const childPath = `${relative}/${child.name}`;
        await this.#add(child.isDirectory() ? `${childPath}/` : childPath, category, result, []);
      }
      return;
    }
    result[category].push({
      path: relative,
      kind: 'directory',
      category,
      files: totals.files,
      bytes: totals.bytes,
      fingerprint: `${fingerprintOf(stat)}:${totals.files}:${totals.dirs}:${totals.bytes}:${totals.newest}`,
    });
  }

  async contents(relative) {
    if (typeof relative !== 'string' || !relative || relative.includes('\0')) throw new UsageError('Choose a folder from the list.');
    const full = this.#absolute(relative);
    const files = [];
    const stack = [full];
    while (stack.length && files.length < CONTENTS_LIMIT) {
      const current = stack.pop();
      for (const child of readdirSync(current, { withFileTypes: true })) {
        const childPath = path.join(current, child.name);
        if (child.isDirectory()) stack.push(childPath);
        else files.push(path.relative(this.#repo.root, childPath).split(path.sep).join('/'));
        if (files.length >= CONTENTS_LIMIT) break;
      }
    }
    files.sort();
    return { path: relative, files, truncated: stack.length > 0 || files.length >= CONTENTS_LIMIT };
  }

  async moveToTrash({ entries, includeIgnored = false, trash }) {
    if (typeof trash !== 'function') {
      throw new WorkflowError('Moving files to the Trash is not available here, so nothing was removed.', { hint: 'Remove the files with your file manager instead.' });
    }
    if (!Array.isArray(entries) || entries.length === 0) throw new UsageError('Choose the files to move to the Trash.');
    if (entries.some((entry) => typeof entry?.path !== 'string' || typeof entry?.fingerprint !== 'string')) throw new UsageError('Preview the files again before removing them.');
    const current = await this.preview();
    const offered = new Map([...current.untracked, ...current.ignored].map((entry) => [entry.path, entry]));
    const changed = [];
    const chosen = [];
    for (const request of entries) {
      const entry = offered.get(request.path);
      if (!entry || entry.fingerprint !== request.fingerprint) changed.push(request.path);
      else if (entry.category === 'ignored' && !includeIgnored) throw new UsageError(`"${entry.path}" is ignored. Choose to include ignored files to remove it.`);
      else chosen.push(entry);
    }
    if (changed.length) {
      throw new WorkflowError(`${changed.length === 1 ? `"${changed[0]}" changed` : `${changed.length} items changed`} since the preview, so nothing was moved to the Trash.`, {
        hint: 'Review the list again: only files you have seen are removed.',
      });
    }
    const moved = [];
    for (const entry of chosen) {
      try {
        await trash(this.#absolute(entry.path));
      } catch (error) {
        const done = moved.length ? `Moved ${moved.length} of ${chosen.length} items to the Trash, then stopped. ` : '';
        throw new WorkflowError(`${done}"${entry.path}" could not be moved to the Trash: ${error.message}. Nothing was deleted.`, {
          hint: 'The remaining files were left where they are. Remove them with your file manager if you still want them gone.',
        });
      }
      moved.push(entry.path);
    }
    return { moved };
  }
}
