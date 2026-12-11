import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { IndexEntries } from '../git/index-entries.js';
import { parseNameStatus } from '../git/status.js';
import { WorkflowError } from '../utils/errors.js';
import { StagingDirectory, writeAtomic } from './directory.js';
import { StagingLock } from './lock.js';

/**
 * Isolated staging areas: one independent Git index per component (project area).
 *
 * Git has one index per working tree. Here every component gets its own index FILE, used
 * through GIT_INDEX_FILE, so `git add`, `git add -p`, `git diff --cached` and `git commit`
 * all run natively against it. Nothing is stored in the repository (see StagingDirectory).
 *
 * An area index always equals "base tree + this component's staged changes", where base
 * is the HEAD tree it was last synchronized with. When HEAD moves (a commit of another
 * component, a pull, a branch switch), the area is re-based onto the new HEAD before it is
 * used: each staged change is carried over unless HEAD changed the same path, which is
 * reported as a conflict and never resolved by guessing.
 *
 * A component commit runs a normal `git commit` (hooks, signing, commit-msg) with
 * GIT_INDEX_FILE pointing at a temporary COPY of the synchronized area index, so the
 * parent is the current HEAD and the tree is HEAD plus exactly that component's staged
 * changes. Only after success is the area cleared. Other areas are never written.
 */

/** A staged change in an area could not be carried onto the current HEAD. */
export class StagingConflictError extends WorkflowError {
  constructor(area, conflicts) {
    super(
      `The "${area}" staging area is out of date: HEAD changed ${conflicts.length} path(s) that are also staged there:\n${conflicts
        .slice(0, 10)
        .map((conflict) => `    ${conflict.path}`)
        .join('\n')}`,
      {
        hint: `Nothing was changed. Review the file(s), then re-stage them ("git-workflow stage <path>") or drop them from the area ("git-workflow unstage --area ${area} <path>").`,
      },
    );
    this.name = 'StagingConflictError';
    this.area = area;
    this.conflicts = conflicts;
  }
}

/** @typedef {{ commit: string | null, tree: string }} Head HEAD's commit (null when unborn) and tree. */

/**
 * @typedef {object} RawChange A difference between an index and a tree (renames appear as
 *   deletion + addition). Paths are latin1 strings, round-tripping any bytes.
 * @property {string} path
 * @property {string} status
 * @property {string | null} before "mode oid", null when absent
 * @property {string | null} after "mode oid", null when absent
 */

const latin1ToText = (file) => Buffer.from(file, 'latin1').toString('utf8');
const nulInput = (paths) => Buffer.from(paths.map((entry) => `${entry}\0`).join(''), 'utf8');
const toIndexEntries = (map) => new Map([...map].map(([file, entry]) => [file, entry ? `${entry} 0` : null]));

/** Stable text for a list of raw changes: which paths, with which staged content. */
const changesKey = (changes) =>
  changes
    .map((change) => `${change.path}\0${change.after ?? '-'}`)
    .sort()
    .join('\n');

/** One component's staging area: its index file and its metadata ({ area, base }). */
class StagingArea {
  #repo;

  /**
   * @param {import('../git/repository.js').Repository} repo
   * @param {StagingDirectory} directory
   * @param {string} name
   */
  constructor(repo, directory, name) {
    this.#repo = repo;
    this.name = name;
    const files = directory.filesOf(name);
    this.indexFile = files.index;
    this.metaFile = files.meta;
  }

  get exists() {
    return existsSync(this.indexFile);
  }

  /** A Git client whose index is this area (or another index file). */
  git(file = this.indexFile) {
    return this.#repo.git.withEnv({ GIT_INDEX_FILE: file });
  }

  /** The metadata, or null when missing or unreadable. */
  meta() {
    try {
      const meta = JSON.parse(readFileSync(this.metaFile, 'utf8'));
      return meta && typeof meta.base === 'string' ? meta : null;
    } catch {
      return null;
    }
  }

  writeBase(tree) {
    writeAtomic(this.metaFile, JSON.stringify({ area: this.name, base: tree }));
  }

  remove() {
    rmSync(this.indexFile, { force: true });
    rmSync(this.metaFile, { force: true });
  }

  /** Replace the index with `tree` plus `entries` (written to a temp file, then renamed). */
  async rebuild(tree, entries = new Map()) {
    const temp = `${this.indexFile}.${process.pid}.new`;
    rmSync(temp, { force: true });
    const git = this.git(temp);
    try {
      await git.check(['read-tree', tree]);
      if (entries.size) await new IndexEntries(git).write(toIndexEntries(entries));
      renameSync(temp, this.indexFile);
    } finally {
      rmSync(temp, { force: true });
    }
    this.writeBase(tree);
  }

  /**
   * Raw differences between this index and a tree.
   * @returns {Promise<RawChange[]>}
   */
  async changes(tree) {
    const out = await this.git().output(
      ['diff-index', '--cached', '--raw', '-z', '--no-renames', '--full-index', '--ignore-submodules=none', tree],
      { encoding: 'buffer' },
    );
    const fields = out.toString('latin1').split('\0');
    const changes = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const header = fields[i];
      if (!header.startsWith(':')) break;
      const [oldMode, newMode, oldOid, newOid, status] = header.slice(1).split(' ');
      changes.push({
        path: fields[i + 1],
        status,
        before: status === 'A' ? null : `${oldMode} ${oldOid}`,
        after: status === 'D' ? null : `${newMode} ${newOid}`,
      });
    }
    return changes;
  }
}

/**
 * The isolated staging areas of one working tree.
 */
export class StagingStore {
  #repo;
  #directory;

  /** @param {import('../git/repository.js').Repository} repo */
  constructor(repo) {
    this.#repo = repo;
    this.#directory = StagingDirectory.of(repo);
  }

  /** Where the areas are stored. */
  get directory() {
    return this.#directory;
  }

  /** Names of the areas that have an index file (configured or not). */
  storedAreas() {
    return this.#directory.areas();
  }

  /** The index file of an area (it may not exist). */
  indexFile(name) {
    return this.#area(name).indexFile;
  }

  /**
   * Run `fn` while holding this worktree's staging lock (see StagingLock).
   * @template T
   * @param {() => Promise<T>} fn
   */
  async withLock(fn) {
    // Also records the owner of staging directories created by older versions.
    this.#directory.ensure(this.#repo.root);
    return new StagingLock(this.#directory.lockFile).hold(fn);
  }

  /**
   * HEAD commit (null before the first commit) and its tree (the empty tree then).
   * @returns {Promise<Head>}
   */
  async head() {
    const commit = await this.#repo.headCommit();
    const tree = commit
      ? await this.#repo.git.output(['rev-parse', `${commit}^{tree}`])
      : await this.#repo.git.output(['hash-object', '-t', 'tree', '--stdin'], { input: '' });
    return { commit, tree };
  }

  /**
   * Re-base an area onto the current HEAD (no-op when it is already based on it).
   * @param {string} name
   * @param {Head} head
   * @returns {Promise<{ conflicts: { path: string, staged: string | null, head: string | null }[] }>}
   */
  async sync(name, head) {
    const area = this.#area(name);
    if (!area.exists) return { conflicts: [] };
    const meta = area.meta();
    if (!meta) {
      throw new WorkflowError(`The "${name}" staging area has no readable metadata (${area.metaFile}).`, {
        hint: `Its index is kept. Inspect it with: GIT_INDEX_FILE='${area.indexFile}' git status`,
      });
    }
    if (meta.base === head.tree) return { conflicts: [] };

    const changes = await area.changes(meta.base);
    const current = changes.length ? await this.#listTree(head.tree) : new Map();
    const carry = new Map();
    const conflicts = [];
    for (const change of changes) {
      const now = current.get(change.path) ?? null;
      if (now === change.before) carry.set(change.path, change.after);
      else if (now === change.after) continue; // HEAD already contains exactly this change
      else conflicts.push({ path: latin1ToText(change.path), staged: change.after, head: now });
    }
    if (conflicts.length) return { conflicts };
    await area.rebuild(head.tree, carry);
    return { conflicts: [] };
  }

  /**
   * Staged files of an area relative to HEAD, as parsed `--name-status` entries (renames detected).
   * @param {string} name
   * @param {Head} head
   */
  async stagedFiles(name, head) {
    const area = this.#area(name);
    if (!area.exists) return [];
    const out = await area
      .git()
      .output(['diff-index', '--cached', '--name-status', '-z', '-M', '--ignore-submodules=none', head.tree], {
        encoding: 'buffer',
      });
    return parseNameStatus(out);
  }

  /**
   * Staged numstat of an area: Map(path → { added, deleted, binary }).
   * @param {string} name
   * @param {Head} head
   */
  async numstat(name, head) {
    const area = this.#area(name);
    const stats = new Map();
    if (!area.exists) return stats;
    const out = await area.git().output(['diff-index', '--cached', '--numstat', '-z', '-M', head.tree]);
    const fields = out.split('\0');
    for (let i = 0; i < fields.length; i += 1) {
      const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(fields[i]);
      if (!match) continue;
      let file = match[3];
      if (file === '') {
        file = fields[i + 2];
        i += 2;
      }
      stats.set(file, { binary: match[1] === '-', added: Number(match[1]) || 0, deleted: Number(match[2]) || 0 });
    }
    return stats;
  }

  /**
   * The staged patch of an area (as `git diff --staged` would show it).
   * @param {string} name
   * @param {Head} head
   */
  async diff(name, head, { stat = false } = {}) {
    const area = this.#area(name);
    if (!area.exists) return '';
    return area.git().output(['diff-index', '--cached', '-M', ...(stat ? ['--stat'] : ['-p']), head.tree], { trim: false });
  }

  /**
   * Overview of every staging area: the configured ones and any stored area whose
   * component was removed from the configuration (so staged work is never hidden).
   * Areas are re-based onto HEAD on the way; conflicts are reported, not resolved.
   * @param {import('../config/schema.js').WorkflowConfig} config
   */
  async list(config) {
    return this.withLock(async () => {
      const head = await this.head();
      const names = [...new Set([...config.areas.map((area) => area.name), ...this.storedAreas()])];
      const areas = [];
      for (const name of names) {
        const configured = config.areas.find((area) => area.name === name) ?? null;
        const entry = { name, area: configured, files: [], conflicts: [], error: null, indexFile: this.indexFile(name) };
        try {
          entry.conflicts = (await this.sync(name, head)).conflicts;
          if (!entry.conflicts.length) entry.files = await this.stagedFiles(name, head);
        } catch (error) {
          // One damaged area must not block the others; it is reported, never deleted.
          entry.error = error.message;
        }
        areas.push(entry);
      }
      return { head, areas };
    });
  }

  /**
   * Stage repository-relative literal paths into one area. With `patch`, Git's own
   * interactive hunk selection runs against the area index.
   * @param {string} name
   * @param {string[]} paths
   */
  async stage(name, paths, { patch = false } = {}) {
    return this.withLock(async () => {
      const head = await this.head();
      const area = this.#area(name);
      if (!area.exists) await this.#create(area, head);
      await this.#syncOrThrow(name, head);
      if (patch) {
        const result = await area.git().interactive(['--literal-pathspecs', 'add', '--patch', '--', ...paths]);
        if (result.code !== 0) {
          throw new WorkflowError(`"git add --patch" exited with code ${result.code}.`, {
            hint: 'Hunks you already accepted stay staged in this area.',
            exitCode: result.code,
          });
        }
      } else {
        await area
          .git()
          .check(['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: nulInput(paths) });
      }
      await this.#dropIfEmpty(area, head);
    });
  }

  /**
   * Unstage paths from an area (they return to the area's base, i.e. HEAD), or clear the
   * whole area when `paths` is null. The working tree is never touched; works on an area
   * that is out of date with HEAD too, so conflicts can always be cleared.
   * @param {string} name
   * @param {string[] | null} paths
   */
  async unstage(name, paths) {
    return this.withLock(async () => {
      const area = this.#area(name);
      if (!area.exists) return 0;
      if (paths === null) {
        area.remove();
        return 1;
      }
      const meta = area.meta();
      if (!meta) throw new WorkflowError(`The "${name}" staging area has no readable metadata.`);
      await area
        .git()
        .check(['--literal-pathspecs', 'reset', '-q', meta.base, '--pathspec-from-file=-', '--pathspec-file-nul'], {
          input: nulInput(paths),
        });
      await this.#dropIfEmpty(area, await this.head());
      return paths.length;
    });
  }

  /**
   * Fingerprint of what an area holds: its staged changes relative to `head`. The area must
   * be synchronized with `head` (as list() leaves it). commit() compares it after re-basing,
   * so a component commit never includes changes staged after the user reviewed the area.
   * @param {string} name
   * @param {Head} head
   */
  async fingerprint(name, head) {
    const area = this.#area(name);
    if (!area.exists) return '';
    return changesKey(await area.changes(head.tree));
  }

  /**
   * Commit exactly one area.
   *
   *   1. refuse during a merge/rebase/cherry-pick/revert (Git would add extra parents);
   *   2. re-base the area onto HEAD (conflicts stop here, nothing changed);
   *   3. `git commit` with GIT_INDEX_FILE = a temporary copy of the area index;
   *   4. on success: clear the area, and bring Git's shared index in line with the new HEAD
   *      for the committed paths, but only where it still matched the old HEAD (so a native
   *      `git status` shows no phantom "undo"; real staged changes there are kept).
   *
   * @param {string} name
   * @param {string[]} paragraphs
   * @param {{ expected?: string }} [options] expected: fingerprint() of the reviewed area
   */
  async commit(name, paragraphs, { expected } = {}) {
    return this.withLock(async () => {
      const operation = this.#repo.operationInProgress();
      if (operation) {
        throw new WorkflowError(`A ${operation} is in progress; component commits are refused until it is finished.`, {
          hint: `Finish or abort it with native Git ("command git ${operation === 'am' ? 'am' : operation} --continue" / "--abort"). The staging areas are kept.`,
        });
      }
      const head = await this.head();
      const area = this.#area(name);
      if (!area.exists) throw new WorkflowError(`Nothing is staged in the "${name}" staging area.`);
      await this.#syncOrThrow(name, head);
      const missing = await this.#missingObjects(area, head);
      if (missing.length) {
        throw new WorkflowError(
          `The "${name}" staging area refers to ${missing.length} object(s) that no longer exist (pruned by "git gc"?).`,
          { hint: `Re-stage the affected files with "git-workflow stage". Missing: ${missing.slice(0, 3).join(', ')}` },
        );
      }
      const changes = await area.changes(head.tree);
      if (changes.length === 0) {
        await this.#dropIfEmpty(area, head);
        throw new WorkflowError(`Nothing is staged in the "${name}" staging area.`);
      }
      if (expected !== undefined && changesKey(changes) !== expected) {
        throw new WorkflowError(
          `The "${name}" staging area changed while the commit was being prepared (something was staged or unstaged there meanwhile). Nothing was committed.`,
          { hint: `Review it with "git-workflow staged ${name}" and run "git commit" again.` },
        );
      }

      const staged = new Set(changes.map((change) => change.path));
      const directory = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-area-'));
      const temp = path.join(directory, 'index');
      try {
        copyFileSync(area.indexFile, temp);
        const args = ['commit', ...paragraphs.flatMap((paragraph) => ['-m', paragraph])];
        const result = await area.git(temp).interactive(args);
        if (result.code !== 0) return { code: result.code, stderr: result.stderr };

        const after = await this.head();
        const parent =
          (await this.#repo.git.run(['rev-parse', '--verify', '--quiet', `${after.commit}^`])).stdout.trim() || null;
        const raced = parent !== head.commit;

        // The area's changes (and anything a hook added) are now in HEAD.
        area.remove();

        // Paths in the commit that were not staged in the area: added by a hook (a formatter
        // run on the whole repository, for example). Reported, so "only <component>" stays true.
        const committed = raced ? [] : await this.#changedBetween(head.tree, after.tree);
        const extra = committed.filter((file) => !staged.has(file)).map(latin1ToText);

        const { kept: sharedKept, unaligned, reason: unalignedReason } = await this.#alignSharedIndex(head.tree, after.tree);
        return { code: 0, stderr: result.stderr, commit: after.commit, sharedKept, unaligned, unalignedReason, raced, extra };
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  #area(name) {
    return new StagingArea(this.#repo, this.#directory, name);
  }

  async #create(area, head) {
    // Which repository these areas belong to, so they can follow it when it is moved.
    this.#directory.ensure(this.#repo.root);
    await area.rebuild(head.tree);
  }

  async #syncOrThrow(name, head) {
    const { conflicts } = await this.sync(name, head);
    if (conflicts.length) throw new StagingConflictError(name, conflicts);
  }

  /** Remove an area's files when it holds no staged change any more. */
  async #dropIfEmpty(area, head) {
    if (!area.exists) return;
    if (area.meta()?.base !== head.tree) return;
    if ((await area.changes(head.tree)).length === 0) area.remove();
  }

  /** Map(path(latin1) → "mode oid") of a tree, recursively. */
  async #listTree(tree) {
    const out = await this.#repo.git.output(['ls-tree', '-r', '-z', '--full-tree', tree], { encoding: 'buffer' });
    const entries = new Map();
    for (const record of out.toString('latin1').split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      const [mode, , oid] = record.slice(0, tab).split(' ');
      entries.set(record.slice(tab + 1), `${mode} ${oid}`);
    }
    return entries;
  }

  /** Object ids an area references that are missing from the object database (e.g. after gc). */
  async #missingObjects(area, head) {
    const changes = await area.changes(head.tree);
    // Submodule pointers (mode 160000) name commits of the submodule, which never live in
    // this repository's object database: they are not "missing".
    const oids = changes
      .filter((change) => change.after && !change.after.startsWith('160000 '))
      .map((change) => change.after.split(' ')[1])
      .filter((oid) => !/^0+$/.test(oid));
    if (oids.length === 0) return [];
    const result = await this.#repo.git.run(['cat-file', '--batch-check'], { input: `${oids.join('\n')}\n` });
    return result.stdout.split('\n').filter((line) => line.endsWith(' missing'));
  }

  /** Raw (latin1) paths that differ between two trees. */
  async #changedBetween(oldTree, newTree) {
    const out = await this.#repo.git.output(['diff-tree', '-r', '-z', '--name-only', '--no-renames', oldTree, newTree], {
      encoding: 'buffer',
    });
    return out.toString('latin1').split('\0').filter(Boolean);
  }

  /**
   * Git's own index (.git/index) still describes the old HEAD for the committed paths.
   * Update those entries to the new HEAD where the index matched the old HEAD; keep (and
   * report) entries the user had staged natively. When another process holds index.lock
   * (an IDE, a background "git status"), retry briefly; if it stays locked, report the
   * paths so the user can align them with one command.
   * @returns {Promise<{ kept: string[], unaligned: string[], reason: string | null }>}
   *   reason: 'locked' when index.lock stayed held, else Git's error text.
   */
  async #alignSharedIndex(oldTree, newTree) {
    const out = await this.#repo.git.output(
      ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--full-index', oldTree, newTree],
      { encoding: 'buffer' },
    );
    const fields = out.toString('latin1').split('\0');
    const shared = new IndexEntries(this.#repo.git);
    for (let attempt = 1; ; attempt += 1) {
      // Re-read the shared index on every attempt: the process that held index.lock may have
      // staged its own version of a committed path meanwhile, and that must be kept.
      const current = await shared.list();
      const updates = new Map();
      const kept = [];
      for (let i = 0; i + 1 < fields.length; i += 2) {
        if (!fields[i].startsWith(':')) break;
        const [oldMode, newMode, oldOid, newOid, status] = fields[i].slice(1).split(' ');
        const file = fields[i + 1];
        const before = status === 'A' ? null : `${oldMode} ${oldOid} 0`;
        const now = current.get(file) ?? null;
        if (now === before) updates.set(file, status === 'D' ? null : `${newMode} ${newOid} 0`);
        else kept.push(latin1ToText(file));
      }
      if (updates.size === 0) return { kept, unaligned: [], reason: null };
      try {
        await shared.write(updates);
        return { kept, unaligned: [], reason: null };
      } catch (error) {
        const detail = String(error.stderr ?? error.message ?? '').trim();
        const locked = /index\.lock/.test(detail);
        if (locked && attempt < 15) {
          await sleep(200);
          continue;
        }
        return { kept, unaligned: [...updates.keys()].map(latin1ToText), reason: locked ? 'locked' : detail || 'unknown error' };
      }
    }
  }
}
