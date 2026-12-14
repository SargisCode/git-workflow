import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

export const HOOK_NAMES = Object.freeze([
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg',
  'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-receive', 'update', 'proc-receive', 'post-receive',
  'post-update', 'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate',
  'fsmonitor-watchman', 'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit', 'post-index-change',
]);

const KNOWN = new Set(HOOK_NAMES);
const DISABLED = '.disabled';
const SIZE_LIMIT = 256 * 1024;
const NEW_HOOK = '#!/bin/sh\n\n';
const hash = (text) => createHash('sha256').update(text).digest('hex');

function requireName(name) {
  if (typeof name !== 'string' || !KNOWN.has(name)) throw new UsageError('Choose one of the hooks Git knows.');
  return name;
}

export class HooksService {
  #repo;
  #platform;

  constructor(repo, { platform = process.platform } = {}) {
    this.#repo = repo;
    this.#platform = platform;
  }

  get #git() {
    return this.#repo.git;
  }

  async #location() {
    const configured = await this.#git.run(['config', '--get', 'core.hooksPath']);
    const hooksPath = configured.code === 0 ? configured.stdout.trim() : null;
    const [gitDir, commonDir] = (await this.#git.output(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).split('\n');
    const dir = hooksPath ? path.resolve(this.#repo.root, hooksPath.replace(/^~(?=$|[\\/])/, this.#git.env?.HOME ?? '')) : path.join(commonDir, 'hooks');
    const inside = (parent) => {
      const relative = path.relative(parent, dir);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    };
    let managed = true;
    let reason = null;
    let shared = false;
    if (hooksPath && !inside(this.#repo.root) && !inside(gitDir) && !inside(commonDir)) {
      managed = false;
      reason = 'core.hooksPath points outside this repository, so these hooks may be shared with other repositories. Edit them in their folder.';
    } else if (hooksPath && inside(this.#repo.root)) {
      shared = true;
    }
    return { dir, configured: hooksPath, managed, reason, shared };
  }

  #entry(dir, file) {
    const full = path.join(dir, file);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return null;
    }
    const executable = this.#platform === 'win32' ? stat.isFile() : (stat.mode & 0o111) !== 0;
    let problem = null;
    if (stat.isSymbolicLink()) problem = 'This hook is a link to another file; edit the file it points to.';
    else if (!stat.isFile()) problem = 'This is not a regular file.';
    else if (stat.size > SIZE_LIMIT) problem = 'This hook is larger than 256 KB.';
    return { file, path: full, size: stat.size, executable, problem };
  }

  async list() {
    const location = await this.#location();
    const files = existsSync(location.dir) ? readdirSync(location.dir) : [];
    const hooks = HOOK_NAMES.map((name) => {
      const active = this.#entry(location.dir, name);
      const disabled = this.#entry(location.dir, `${name}${DISABLED}`);
      const sample = files.includes(`${name}.sample`);
      const state = active ? 'enabled' : disabled ? 'disabled' : 'missing';
      const current = active ?? disabled;
      return {
        name,
        state,
        sample,
        executable: current?.executable ?? false,
        problem: current?.problem ?? null,
        willRun: state === 'enabled' && Boolean(current?.executable) && !current?.problem,
      };
    }).filter((hook) => hook.state !== 'missing' || hook.sample || ['pre-commit', 'commit-msg', 'prepare-commit-msg', 'pre-push', 'post-checkout', 'post-merge', 'pre-rebase', 'post-commit'].includes(hook.name))
      .sort((a, b) => Number(a.state === 'missing') - Number(b.state === 'missing'));
    const others = files.filter((file) => !file.endsWith('.sample') && !KNOWN.has(file) && !(file.endsWith(DISABLED) && KNOWN.has(file.slice(0, -DISABLED.length))));
    return { ...location, platform: this.#platform, hooks, others };
  }

  async #managed(name) {
    requireName(name);
    const location = await this.#location();
    if (!location.managed) throw new UsageError(location.reason);
    return location;
  }

  async read({ name } = {}) {
    const location = await this.#managed(name);
    const active = this.#entry(location.dir, name);
    const disabled = this.#entry(location.dir, `${name}${DISABLED}`);
    const current = active ?? disabled;
    if (current?.problem) throw new UsageError(current.problem);
    if (!current) {
      const samplePath = path.join(location.dir, `${name}.sample`);
      const sample = existsSync(samplePath) && lstatSync(samplePath).size <= SIZE_LIMIT ? readFileSync(samplePath, 'utf8') : null;
      return { name, exists: false, state: 'missing', text: NEW_HOOK, sample, hash: null, path: path.join(location.dir, name) };
    }
    const text = readFileSync(current.path, 'utf8');
    if (text.includes('\0')) throw new UsageError('This hook is a binary file and cannot be edited here.');
    return { name, exists: true, state: active ? 'enabled' : 'disabled', text, sample: null, hash: hash(text), path: current.path };
  }

  async write({ name, text, hash: expected = null } = {}) {
    if (typeof text !== 'string' || text.includes('\0') || text.length > SIZE_LIMIT) throw new UsageError('The hook text is not valid.');
    const location = await this.#managed(name);
    const current = await this.read({ name });
    if ((current.hash ?? null) !== (expected ?? null)) throw new UsageError('The hook changed on disk after you opened it. Reopen it to see the new version.');
    mkdirSync(location.dir, { recursive: true });
    const target = current.exists ? current.path : path.join(location.dir, name);
    const temporary = `${target}.git-workflow-${process.pid}.tmp`;
    writeFileSync(temporary, text, { mode: current.exists ? lstatSync(target).mode & 0o777 : 0o755 });
    renameSync(temporary, target);
    return this.read({ name });
  }

  async setEnabled({ name, enabled } = {}) {
    const location = await this.#managed(name);
    const active = path.join(location.dir, name);
    const disabled = `${active}${DISABLED}`;
    const [from, to] = enabled ? [disabled, active] : [active, disabled];
    if (!existsSync(from)) throw new UsageError(enabled ? 'There is no disabled hook to turn on.' : 'There is no hook to turn off.');
    if (existsSync(to)) throw new UsageError(`Both ${path.basename(active)} and ${path.basename(disabled)} exist; remove one of them first.`);
    renameSync(from, to);
    return { name, state: enabled ? 'enabled' : 'disabled' };
  }

  async setExecutable({ name, executable } = {}) {
    if (this.#platform === 'win32') throw new UsageError('Windows has no executable flag; Git for Windows runs any hook file that exists.');
    const location = await this.#managed(name);
    const current = this.#entry(location.dir, name) ?? this.#entry(location.dir, `${name}${DISABLED}`);
    if (!current) throw new UsageError('That hook does not exist.');
    if (current.problem) throw new UsageError(current.problem);
    const mode = lstatSync(current.path).mode & 0o777;
    chmodSync(current.path, executable ? mode | 0o111 : mode & ~0o111);
    return { name, executable: executable === true };
  }
}
