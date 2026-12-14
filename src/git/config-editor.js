import os from 'node:os';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

export const CONFIG_SCOPES = Object.freeze(['system', 'global', 'local', 'worktree']);
const EDITABLE = new Set(['global', 'local', 'worktree']);
const KEY = /^[A-Za-z][A-Za-z0-9-]*(\.[^\n\0]+)?\.[A-Za-z][A-Za-z0-9-]*$/;
const VALUE_LIMIT = 4096;

export const COMMON_SETTINGS = Object.freeze([
  { key: 'user.name', detail: 'Name recorded as the author of your commits.' },
  { key: 'user.email', detail: 'Email recorded as the author of your commits.' },
  { key: 'core.editor', detail: 'Program Git opens to edit messages, for example “code --wait” or “nano”.' },
  { key: 'init.defaultBranch', detail: 'Name of the first branch in new repositories, for example “main”.' },
  { key: 'pull.rebase', detail: '“true” rebases your commits on pull, “false” merges.' },
  { key: 'fetch.prune', detail: '“true” removes remote branches that were deleted on the remote at each fetch.' },
  { key: 'commit.gpgsign', detail: '“true” signs every new commit.' },
]);

function requireScope(scope) {
  if (!EDITABLE.has(scope)) throw new UsageError(scope === 'system' ? 'System settings need administrator rights; change them outside git-workflow.' : 'Choose where to save the setting: this repository, this worktree or all your repositories.');
  return scope;
}

function requireKey(key) {
  if (typeof key !== 'string' || key.length > 200 || !KEY.test(key)) throw new UsageError('Use a setting name like “section.name” or “section.subsection.name”.');
  return key;
}

function requireValue(value) {
  if (typeof value !== 'string' || value.length > VALUE_LIMIT || /[\0\n\r]/.test(value)) throw new UsageError('Use a single-line value.');
  return value;
}

export function parseConfigList(output) {
  const parts = output.split('\0');
  const entries = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [scope, origin, item] = [parts[i], parts[i + 1], parts[i + 2]];
    const newline = item.indexOf('\n');
    const key = newline === -1 ? item : item.slice(0, newline);
    const value = newline === -1 ? null : item.slice(newline + 1);
    const file = origin.startsWith('file:') ? origin.slice(5) : null;
    entries.push({ scope, origin, file, key, value });
  }
  return entries;
}

export class ConfigEditorService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #gitPath(name) {
    const [gitDir, commonDir] = (await this.#git.output(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).split('\n');
    return path.normalize(path.join(name === 'config' ? commonDir : gitDir, name));
  }

  #globalFile() {
    const env = this.#git.env ?? process.env;
    if (env.GIT_CONFIG_GLOBAL) return env.GIT_CONFIG_GLOBAL;
    return path.join(env.HOME || env.USERPROFILE || os.homedir(), '.gitconfig');
  }

  async list() {
    const result = await this.#git.run(['config', '--list', '--show-origin', '--show-scope', '-z']);
    if (result.code !== 0) throw new UsageError(`Git could not read its settings: ${result.stderr.trim().split('\n').pop()}`);
    const parsed = parseConfigList(result.stdout);
    const worktreeEnabled = parsed.some((entry) => entry.key.toLowerCase() === 'extensions.worktreeconfig' && /^(true|yes|on|1)$/i.test(entry.value ?? 'true'));
    const files = {
      system: parsed.find((entry) => entry.scope === 'system')?.file ?? null,
      global: parsed.find((entry) => entry.scope === 'global')?.file ?? this.#globalFile(),
      local: await this.#gitPath('config'),
      worktree: worktreeEnabled ? await this.#gitPath('config.worktree') : null,
    };
    const entries = parsed.map((entry, index) => {
      const file = entry.scope === 'local' || entry.scope === 'worktree' ? files[entry.scope] : entry.file && path.resolve(this.#repo.root, entry.file);
      return { ...entry, file, index, editable: EDITABLE.has(entry.scope) && Boolean(file) };
    });
    return { entries, files, worktreeEnabled, common: COMMON_SETTINGS };
  }

  #scopeArgs(scope) {
    requireScope(scope);
    if (scope === 'worktree') return ['--worktree'];
    return [`--${scope}`];
  }

  async #worktreeCheck(scope) {
    if (scope !== 'worktree') return;
    const { worktreeEnabled } = await this.list();
    if (!worktreeEnabled) throw new UsageError('Worktree settings are not turned on in this repository (extensions.worktreeConfig), so they would be saved in the repository settings instead.');
  }

  async #write(args) {
    const result = await this.#git.run(['config', ...args]);
    if (result.code === 0) return;
    const detail = result.stderr.trim().split('\n').pop() || `git config exited with ${result.code}`;
    if (result.code === 5) throw new UsageError(`That setting has several values; edit them one by one. (${detail})`);
    throw new UsageError(detail);
  }

  async add({ scope, key, value } = {}) {
    const args = this.#scopeArgs(scope);
    await this.#worktreeCheck(scope);
    await this.#write([...args, '--add', requireKey(key), requireValue(value)]);
    return { scope, key, value };
  }

  async set({ scope, key, value, previous } = {}) {
    const args = this.#scopeArgs(scope);
    await this.#worktreeCheck(scope);
    requireKey(key);
    requireValue(value);
    if (previous === null || previous === undefined) await this.#write([...args, key, value]);
    else await this.#write([...args, '--fixed-value', '--replace-all', key, value, requireValue(previous)]);
    return { scope, key, value };
  }

  async unset({ scope, key, value } = {}) {
    const args = this.#scopeArgs(scope);
    await this.#worktreeCheck(scope);
    requireKey(key);
    if (value === null || value === undefined) await this.#write([...args, '--unset-all', key]);
    else await this.#write([...args, '--fixed-value', '--unset-all', key, requireValue(value)]);
    return { scope, key };
  }
}
