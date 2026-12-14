import path from 'node:path';
import { UsageError, WorkflowError } from '../utils/errors.js';

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const TARGETS = new Set(['worktree', 'index', 'both']);
const MAX_PATHS = 5000;
const DIFF_LIMIT = 512 * 1024;

function splitZ(text) {
  return text.split('\0').filter(Boolean);
}

function nameStatus(text) {
  const map = new Map();
  const parts = text.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i]) break;
    map.set(parts[i + 1], parts[i][0]);
  }
  return map;
}

function statusCodes(text) {
  const map = new Map();
  const parts = text.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const record = parts[i];
    if (!record) continue;
    map.set(record.slice(3), record.slice(0, 2));
    if (record[0] === 'R' || record[0] === 'C') i += 1;
  }
  return map;
}

const CHANGE = { M: 'update', T: 'update', D: 'create', A: 'remove' };

export function requireRestorePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) throw new UsageError('Choose the files to restore.');
  if (paths.length > MAX_PATHS) throw new UsageError(`Restore at most ${MAX_PATHS} files at a time.`);
  for (const entry of paths) {
    if (typeof entry !== 'string' || !entry || entry.includes('\0') || path.isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) {
      throw new UsageError('File paths must be relative to the repository root.');
    }
  }
  return [...new Set(paths)];
}

export class RestoreService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #commit(sha) {
    if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new UsageError('Choose a commit to restore from.');
    if ((await this.#git.run(['cat-file', '-e', `${sha}^{commit}`])).code !== 0) throw new UsageError('Git does not have this commit.');
    return sha;
  }

  async preview({ sha, paths, target }) {
    await this.#commit(sha);
    if (!TARGETS.has(target)) throw new UsageError('Restore to the working tree, the staging area, or both.');
    const files = requireRestorePaths(paths);
    const inSource = new Set(splitZ(await this.#git.output(['ls-tree', '-r', '-z', '--name-only', '--full-tree', sha], { trim: false })));
    const tracked = new Set(splitZ(await this.#git.output(['ls-files', '-z', '--cached', '--full-name'], { trim: false })));
    const worktreeDiff = nameStatus(await this.#git.output(['diff', '--no-renames', '--name-status', '-z', sha], { trim: false }));
    const indexDiff = nameStatus(await this.#git.output(['diff', '--cached', '--no-renames', '--name-status', '-z', sha], { trim: false }));
    const status = statusCodes(await this.#git.output(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { trim: false }));
    const toWorktree = target !== 'index';
    const toIndex = target !== 'worktree';
    const result = [];
    for (const file of files) {
      const code = status.get(file) ?? '  ';
      const untracked = code === '??';
      const known = inSource.has(file) || tracked.has(file);
      let change = 'same';
      if (toWorktree && untracked && inSource.has(file)) change = 'update';
      else if (toWorktree && worktreeDiff.has(file)) change = CHANGE[worktreeDiff.get(file)] ?? 'update';
      else if (toIndex && indexDiff.has(file)) change = CHANGE[indexDiff.get(file)] ?? 'update';
      if (!known) change = 'same';
      const staged = code[0] !== ' ' && code[0] !== '?';
      const unstaged = code[1] !== ' ' && !untracked;
      const losesWorktree = toWorktree && (unstaged || (untracked && inSource.has(file)));
      const losesIndex = toIndex && staged && (unstaged || target === 'both');
      result.push({
        path: file,
        change,
        inSource: inSource.has(file),
        uncommitted: change !== 'same' && (losesWorktree || losesIndex),
        staged,
        unstaged,
        untracked,
      });
    }
    return { sha, target, files: result };
  }

  async diff({ sha, path: file, target, ignoreWhitespace = false }) {
    await this.#commit(sha);
    const [checked] = requireRestorePaths([file]);
    const args = ['--literal-pathspecs', 'diff', '-R', ...(ignoreWhitespace ? ['-w'] : []), ...(target === 'index' ? ['--cached'] : []), sha, '--', checked];
    const text = await this.#git.output(args, { trim: false });
    return text.length > DIFF_LIMIT ? { text: text.slice(0, DIFF_LIMIT), truncated: true } : { text, truncated: false };
  }

  async apply({ sha, paths, target, acknowledged = [] }) {
    const preview = await this.preview({ sha, paths, target });
    const seen = new Set(Array.isArray(acknowledged) ? acknowledged : []);
    const unseen = preview.files.filter((file) => file.uncommitted && !seen.has(file.path));
    if (unseen.length) {
      throw new WorkflowError(`${unseen.length === 1 ? `"${unseen[0].path}" has` : `${unseen.length} files have`} uncommitted changes that you have not reviewed, so nothing was restored.`, {
        hint: 'Preview the restore again to see which changes would be lost.',
      });
    }
    const changing = preview.files.filter((file) => file.change !== 'same').map((file) => file.path);
    if (changing.length === 0) return { restored: [] };
    const args = ['--literal-pathspecs', 'restore', `--source=${sha}`, ...(target !== 'index' ? ['--worktree'] : []), ...(target !== 'worktree' ? ['--staged'] : []), '--pathspec-from-file=-', '--pathspec-file-nul'];
    const result = await this.#git.run(args, { input: `${changing.join('\0')}\0` });
    if (result.code !== 0) throw new WorkflowError(`Could not restore the files: ${result.stderr.trim() || `git exited with ${result.code}`}`);
    return { restored: changing };
  }
}
