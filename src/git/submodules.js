import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseCloneSource } from '../app/clone.js';
import { UsageError } from '../utils/errors.js';

const STATES = Object.freeze({
  ' ': { state: 'ok', label: 'Up to date' },
  '-': { state: 'uninitialized', label: 'Not initialized' },
  '+': { state: 'moved', label: 'Checked out at a different commit than recorded' },
  U: { state: 'conflict', label: 'Merge conflict' },
});

function requireRelative(value, what = 'path') {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.startsWith('-') || path.isAbsolute(value)) throw new UsageError(`Enter a ${what} inside the repository.`);
  const normal = path.posix.normalize(value.trim().replaceAll('\\', '/')).replace(/\/$/, '');
  if (normal === '.' || normal.startsWith('../') || normal === '..') throw new UsageError(`Enter a ${what} inside the repository.`);
  return normal;
}

function requirePaths(paths) {
  if (paths === undefined || paths === null) return [];
  if (!Array.isArray(paths)) throw new UsageError('Choose submodules.');
  return paths.map((entry) => requireRelative(entry));
}

export function submoduleUrl(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (/^\.\.?\//.test(text) && !/\s/.test(text)) return text;
  if (path.isAbsolute(text) && existsSync(text) && !text.includes('\0')) return text;
  return parseCloneSource(text).url;
}

export function parseSubmoduleStatus(output) {
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const match = /^([ +\-U])([0-9a-f]+) (.+?)(?: \((.*)\))?$/.exec(line);
      if (!match) return null;
      const [, flag, sha, file, describe] = match;
      return { flag, ...STATES[flag], sha, path: file, describe: describe ?? null };
    })
    .filter(Boolean);
}

export class SubmodulesService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #fail(args, message) {
    const result = await this.#git.run(args);
    if (result.code !== 0) throw new UsageError(`${message}: ${result.stderr.trim().split('\n').filter(Boolean).pop() ?? `git exited with ${result.code}`}`);
    return result.stdout;
  }

  async #modules(dir, prefix) {
    const file = path.join(dir, '.gitmodules');
    if (!existsSync(file)) return [];
    const result = await this.#git.at(dir).run(['config', '-z', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url|branch)$']);
    if (result.code !== 0) return [];
    const byName = new Map();
    for (const item of result.stdout.split('\0').filter(Boolean)) {
      const newline = item.indexOf('\n');
      const key = item.slice(0, newline);
      const value = item.slice(newline + 1);
      const match = /^submodule\.(.+)\.(path|url|branch)$/.exec(key);
      if (!match) continue;
      const entry = byName.get(match[1]) ?? { name: match[1] };
      entry[match[2]] = value;
      byName.set(match[1], entry);
    }
    return [...byName.values()].map((entry) => ({ ...entry, path: prefix ? `${prefix}/${entry.path}` : entry.path }));
  }

  async list() {
    const status = parseSubmoduleStatus(await this.#fail(['submodule', 'status', '--recursive'], 'Git could not read the submodules'));
    const declared = await this.#modules(this.#repo.root, '');
    for (const entry of status) {
      if (entry.state === 'uninitialized') continue;
      const dir = path.join(this.#repo.root, entry.path);
      for (const nested of await this.#modules(dir, entry.path)) if (!declared.some((item) => item.path === nested.path)) declared.push(nested);
    }
    const urls = new Map();
    const config = await this.#git.run(['config', '-z', '--get-regexp', '^submodule\\..*\\.url$']);
    for (const item of config.code === 0 ? config.stdout.split('\0').filter(Boolean) : []) {
      const newline = item.indexOf('\n');
      urls.set(item.slice(0, newline).replace(/^submodule\./, '').replace(/\.url$/, ''), item.slice(newline + 1));
    }
    const submodules = [];
    for (const entry of status) {
      const info = declared.find((item) => item.path === entry.path) ?? {};
      const depth = entry.path.split('/').length - 1;
      const parent = status.filter((other) => other !== entry && entry.path.startsWith(`${other.path}/`)).sort((a, b) => b.path.length - a.path.length)[0]?.path ?? null;
      let changes = null;
      if (entry.state !== 'uninitialized') {
        const result = await this.#git.at(path.join(this.#repo.root, entry.path)).run(['status', '--porcelain=v1', '-z', '--ignore-submodules=none']);
        changes = result.code === 0 ? result.stdout.split('\0').filter(Boolean).length : null;
      }
      submodules.push({
        ...entry,
        name: info.name ?? entry.path,
        url: info.url ?? null,
        configuredUrl: parent ? null : urls.get(info.name ?? entry.path) ?? null,
        branch: info.branch ?? null,
        parent,
        nested: depth > 0 && Boolean(parent),
        changes,
      });
    }
    return { submodules, hasModulesFile: existsSync(path.join(this.#repo.root, '.gitmodules')) };
  }

  async add({ url, path: target, branch = null } = {}) {
    const source = submoduleUrl(url);
    const where = requireRelative(target, 'folder');
    if (existsSync(path.join(this.#repo.root, where))) throw new UsageError(`${where} already exists.`);
    const args = ['submodule', 'add'];
    if (branch) {
      if (typeof branch !== 'string' || !/^[^\s~^:?*[\\]+$/.test(branch) || branch.startsWith('-')) throw new UsageError('That is not a valid branch name.');
      args.push('-b', branch);
    }
    await this.#fail([...args, '--', source, where], 'The submodule could not be added');
    return { path: where, url: source };
  }

  async init({ paths, recursive = false } = {}) {
    const list = requirePaths(paths);
    if (recursive) return this.update({ paths: list, recursive: true, init: true });
    await this.#fail(['submodule', 'init', '--', ...list], 'The submodules could not be initialized');
    return { paths: list };
  }

  async update({ paths, recursive = false, init = false } = {}) {
    const list = requirePaths(paths);
    const args = ['submodule', 'update'];
    if (init) args.push('--init');
    if (recursive) args.push('--recursive');
    await this.#fail([...args, '--', ...list], 'The submodules could not be updated');
    return { paths: list };
  }

  async sync({ paths, recursive = false } = {}) {
    const list = requirePaths(paths);
    await this.#fail(['submodule', 'sync', ...(recursive ? ['--recursive'] : []), '--', ...list], 'The submodule addresses could not be synchronized');
    return { paths: list };
  }

  async #changesOf(target) {
    const { submodules } = await this.list();
    const entry = submodules.find((item) => item.path === target);
    if (!entry) throw new UsageError(`${target} is not a submodule.`);
    if (entry.nested) throw new UsageError(`${target} belongs to the submodule ${entry.parent}; change it from inside that submodule.`);
    return entry;
  }

  async deinit({ path: target } = {}) {
    const where = requireRelative(target);
    const entry = await this.#changesOf(where);
    if (entry.changes) throw new UsageError(`${where} has uncommitted changes. Commit or discard them inside the submodule first.`);
    await this.#fail(['submodule', 'deinit', '--', where], 'The submodule could not be deinitialized');
    return { path: where };
  }

  async remove({ path: target } = {}) {
    const where = requireRelative(target);
    const entry = await this.#changesOf(where);
    if (entry.changes) throw new UsageError(`${where} has uncommitted changes. Commit or discard them inside the submodule first.`);
    await this.#fail(['rm', '--', where], 'The submodule could not be removed');
    return { path: where };
  }
}
