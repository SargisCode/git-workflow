import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { stateDir } from '../config/home.js';
import { check, listStage, writeEntries } from '../git/partial-commit.js';
import { getHeadCommit, getOperationInProgress } from '../git/repository.js';
import { parseNameStatus } from '../git/status.js';
import { WorkflowError } from '../utils/errors.js';

/**
 * Isolated staging areas: one independent Git index per component (project area).
 *
 * Git has one index per working tree. Here every component gets its own index FILE, used
 * through GIT_INDEX_FILE, so `git add`, `git add -p`, `git diff --cached` and `git commit`
 * all run natively against it. Nothing is stored in the repository:
 *
 *   ~/.git-workflow/state/staging/<worktree id>/<component>.index   a normal Git index
 *   ~/.git-workflow/state/staging/<worktree id>/<component>.json    { base: <tree id> }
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

const AREA_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\.index$/;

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

// --- storage ----------------------------------------------------------------------------

export function stagingDir(repo) {
  return path.join(stateDir(repo.git?.env ?? process.env), 'staging', repo.id);
}

// A leading dot: component names start with a letter or digit, so no "<name>.json" area
// metadata file can ever have this name.
const OWNER_FILE = '.owner.json';
// Written by an earlier development version. It can also be the metadata of a component
// named "repository", so it is only read as an owner record when it has no "base".
const LEGACY_OWNER_FILE = 'repository.json';

/** The working-tree root a staging directory belongs to, or null when unknown. */
function readOwner(dir) {
  for (const name of [OWNER_FILE, LEGACY_OWNER_FILE]) {
    try {
      const owner = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
      if (owner && typeof owner.root === 'string' && owner.base === undefined) return owner.root;
    } catch {
      // missing or unreadable: try the next name
    }
  }
  return null;
}

/** Record which repository a staging directory belongs to (once). */
function writeOwner(repo, dir) {
  const owner = path.join(dir, OWNER_FILE);
  if (!existsSync(owner)) writeAtomic(owner, JSON.stringify({ root: repo.root }));
}

/** The staging id of a working tree (see openRepository: real common dir + real root). */
const worktreeId = (commonDir, root) => createHash('sha256').update(`${commonDir}\0${root}`).digest('hex');

/** Names of the areas stored in one staging directory. */
function areasIn(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => AREA_FILE.exec(name)?.[1])
    .filter(Boolean)
    .sort();
}

/**
 * Move the staging directory `from` to `to`. An existing `to` is replaced only when it is
 * empty (no areas, no lock): staging areas are never merged.
 * @returns {string | null} why it was not moved
 */
function moveStagingDir(from, to, root) {
  if (existsSync(to)) {
    const contents = readdirSync(to).filter((name) => name !== OWNER_FILE);
    if (contents.length) {
      return `${to} already exists (${contents.includes('.lock') ? 'a staging operation is running' : 'it has its own staging areas'}); the old ones are in ${from}`;
    }
    rmSync(to, { recursive: true, force: true });
  }
  renameSync(from, to);
  writeAtomic(path.join(to, OWNER_FILE), JSON.stringify({ root }));
  if (readOwner(to) === root) {
    const legacy = path.join(to, LEGACY_OWNER_FILE);
    try {
      const old = JSON.parse(readFileSync(legacy, 'utf8'));
      if (old && old.base === undefined) rmSync(legacy, { force: true });
    } catch {
      // not there, or the metadata of a component named "repository": keep it
    }
  }
  return null;
}

/**
 * After a repository was moved, attach the staging areas stored for its old location to the
 * repository at its new location: the main working tree's (`oldRoot` → `repo`, which must be
 * the main working tree) and those of its linked worktrees (`worktrees`: each linked
 * worktree's old and new root; equal when only the main working tree moved).
 *
 * Staging directories are recognized by their owner file or, for those created before
 * owners were recorded, by the id the working tree had at its old location.
 *
 * @param {{ root: string, commonDir: string, git?: object }} repo
 * @param {string} oldRoot
 * @param {{ worktrees?: { from: string, to: string }[] }} [options]
 * @returns {{ adopted: string[], blocked: string[] }} adopted: area names (worktree areas
 *   as "name (worktree <root>)"); blocked: why old staging areas could not be attached.
 */
export function adoptStaging(repo, oldRoot, { worktrees = [] } = {}) {
  const base = path.dirname(stagingDir(repo));
  const adopted = [];
  const blocked = [];
  if (!existsSync(base)) return { adopted, blocked };
  const oldCommon = path.join(oldRoot, '.git');
  const owners = new Map();
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    owners.set(entry.name, readOwner(path.join(base, entry.name))); // null: created before owners were recorded
  }

  const moves = [
    { from: oldRoot, to: repo.root, target: stagingDir(repo), label: (name) => name, byOwner: true },
    ...worktrees.map(({ from, to }) => ({
      from,
      to,
      target: path.join(base, worktreeId(repo.commonDir, to)),
      label: (name) => `${name} (worktree ${to})`,
      // A linked worktree that did not move keeps its root: only the id tells old from new.
      byOwner: false,
    })),
  ];
  for (const move of moves) {
    const oldId = worktreeId(oldCommon, move.from);
    const source = [...owners].find(([name, owner]) => {
      if (path.join(base, name) === move.target) return false;
      if (name === oldId) return true;
      return move.byOwner && owner === move.from;
    });
    if (!source) continue;
    const dir = path.join(base, source[0]);
    const reason = moveStagingDir(dir, move.target, move.to);
    if (reason) blocked.push(reason);
    else adopted.push(...areasIn(move.target).map(move.label));
    owners.delete(source[0]);
  }
  return { adopted, blocked };
}

function filesOf(repo, name) {
  const dir = stagingDir(repo);
  return { dir, index: path.join(dir, `${name}.index`), meta: path.join(dir, `${name}.json`) };
}

function readMeta(file) {
  try {
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    return meta && typeof meta.base === 'string' ? meta : null;
  } catch {
    return null;
  }
}

function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

/** Names of the areas that have an index file (configured or not). */
export function storedAreas(repo) {
  const dir = stagingDir(repo);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => AREA_FILE.exec(name)?.[1])
    .filter(Boolean)
    .sort();
}

/**
 * Run `fn` while holding this worktree's staging lock, so two git-workflow processes never
 * stage into or commit from the staging areas at the same time. A lock left behind by a
 * process that no longer exists is taken over.
 */
export async function withStagingLock(repo, fn) {
  const { dir } = filesOf(repo, 'x');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Also records the owner of staging directories created by older versions.
  writeOwner(repo, dir);
  const lock = path.join(dir, '.lock');
  for (let attempt = 0; ; attempt += 1) {
    if (createLock(lock)) break;
    let owner;
    try {
      owner = readLockOwner(lock);
    } catch (read) {
      if (read.code === 'ENOENT' && attempt < 20) continue; // released meanwhile: retry
      throw read;
    }
    if (owner.alive || attempt > 20) {
      throw new WorkflowError(
        `Another git-workflow staging operation is running (process ${owner.pid || 'unknown'}).`,
        { hint: `Wait for it to finish. If no git-workflow process is running, remove ${lock}.` },
      );
    }
    removeStaleLock(lock, owner.text);
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Create the lock file with this process id already in it (written to a private file, then
 * hard-linked into place), so no other process can ever see an empty lock.
 * @returns {boolean} false when the lock exists
 */
function createLock(lock) {
  const temp = `${lock}.${process.pid}.new`;
  writeFileSync(temp, String(process.pid), { mode: 0o600 });
  try {
    linkSync(temp, lock);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) throw error;
    // No hard links on this file system: create it directly. A reader that sees it before
    // the id is written treats it as held (readLockOwner: a new empty lock is "alive").
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (direct) {
      if (direct.code === 'EEXIST') return false;
      throw direct;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Who holds the lock: { pid, text, alive }. Throws ENOENT when it was released. */
function readLockOwner(lock) {
  const text = readFileSync(lock, 'utf8');
  const pid = /^\d+$/.test(text.trim()) ? Number(text.trim()) : 0;
  if (pid <= 0) {
    // Not written by this version (an empty or garbled file): stale once it is old.
    return { pid, text, alive: Date.now() - statSync(lock).mtimeMs < 10_000 };
  }
  try {
    process.kill(pid, 0);
    return { pid, text, alive: true };
  } catch (probe) {
    return { pid, text, alive: probe.code === 'EPERM' };
  }
}

/**
 * Remove a lock held by a process that no longer exists. The lock is first moved aside and
 * removed only if it still is that stale lock: when two processes take over the same stale
 * lock, the second one must not delete the lock the first one has created meanwhile.
 */
export function removeStaleLock(lock, staleText) {
  const aside = `${lock}.${process.pid}.stale`;
  try {
    renameSync(lock, aside);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  let text = null;
  try {
    text = readFileSync(aside, 'utf8');
  } catch {
    // unreadable: treat as not ours to delete
  }
  if (text !== staleText) {
    // Another process took the lock over meanwhile: put its lock back (never over a newer one).
    try {
      linkSync(aside, lock);
    } catch {
      // the lock path is taken again; that process holds the lock now
    }
  }
  rmSync(aside, { force: true });
}

// --- Git helpers ----------------------------------------------------------------------

const indexGit = (repo, file) => repo.git.withEnv({ GIT_INDEX_FILE: file });

/** HEAD commit (null before the first commit) and its tree (the empty tree then). */
export async function headInfo(repo) {
  const commit = await getHeadCommit(repo);
  const tree = commit
    ? await repo.git.output(['rev-parse', `${commit}^{tree}`])
    : await repo.git.output(['hash-object', '-t', 'tree', '--stdin'], { input: '' });
  return { commit, tree };
}

/** Map(path(latin1) → "mode oid") of a tree, recursively. */
async function listTree(repo, tree) {
  const out = await repo.git.output(['ls-tree', '-r', '-z', '--full-tree', tree], {
    encoding: 'buffer',
  });
  const entries = new Map();
  for (const record of out.toString('latin1').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), `${mode} ${oid}`);
  }
  return entries;
}

/**
 * Raw differences between an index and a tree: [{ path, before, after }] where before/after
 * are "mode oid" or null (absent). Renames appear as deletion + addition.
 */
async function rawChanges(git, tree) {
  const out = await git.output(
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

const toIndexEntries = (map) =>
  new Map([...map].map(([file, entry]) => [file, entry ? `${entry} 0` : null]));

// --- area lifecycle --------------------------------------------------------------------

async function createArea(repo, name, head) {
  const files = filesOf(repo, name);
  mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  // Which repository these areas belong to, so they can follow it when it is moved.
  writeOwner(repo, files.dir);
  const temp = `${files.index}.${process.pid}.new`;
  rmSync(temp, { force: true });
  await check(indexGit(repo, temp), ['read-tree', head.tree]);
  renameSync(temp, files.index);
  writeAtomic(files.meta, JSON.stringify({ area: name, base: head.tree }));
}

/**
 * Re-base an area onto the current HEAD (no-op when it is already based on it).
 * @returns {Promise<{ conflicts: { path: string, staged: string | null, head: string | null }[] }>}
 */
export async function syncArea(repo, name, head) {
  const files = filesOf(repo, name);
  if (!existsSync(files.index)) return { conflicts: [] };
  const meta = readMeta(files.meta);
  if (!meta) {
    throw new WorkflowError(`The "${name}" staging area has no readable metadata (${files.meta}).`, {
      hint: `Its index is kept. Inspect it with: GIT_INDEX_FILE='${files.index}' git status`,
    });
  }
  if (meta.base === head.tree) return { conflicts: [] };

  const changes = await rawChanges(indexGit(repo, files.index), meta.base);
  const current = changes.length ? await listTree(repo, head.tree) : new Map();
  const carry = new Map();
  const conflicts = [];
  for (const change of changes) {
    const now = current.get(change.path) ?? null;
    if (now === change.before) carry.set(change.path, change.after);
    else if (now === change.after) continue; // HEAD already contains exactly this change
    else conflicts.push({ path: Buffer.from(change.path, 'latin1').toString('utf8'), staged: change.after, head: now });
  }
  if (conflicts.length) return { conflicts };

  const temp = `${files.index}.${process.pid}.new`;
  rmSync(temp, { force: true });
  const git = indexGit(repo, temp);
  try {
    await check(git, ['read-tree', head.tree]);
    if (carry.size) await writeEntries(git, toIndexEntries(carry));
    renameSync(temp, files.index);
  } finally {
    rmSync(temp, { force: true });
  }
  writeAtomic(files.meta, JSON.stringify({ area: name, base: head.tree }));
  return { conflicts: [] };
}

async function syncOrThrow(repo, name, head) {
  const { conflicts } = await syncArea(repo, name, head);
  if (conflicts.length) throw new StagingConflictError(name, conflicts);
}

/** Staged files of an area relative to HEAD, as parsed `--name-status` entries (renames detected). */
export async function areaStagedFiles(repo, name, head) {
  const files = filesOf(repo, name);
  if (!existsSync(files.index)) return [];
  const out = await indexGit(repo, files.index).output(
    ['diff-index', '--cached', '--name-status', '-z', '-M', '--ignore-submodules=none', head.tree],
    { encoding: 'buffer' },
  );
  return parseNameStatus(out);
}

/** Staged numstat of an area: Map(path → { added, deleted, binary }). */
export async function areaNumstat(repo, name, head) {
  const files = filesOf(repo, name);
  const stats = new Map();
  if (!existsSync(files.index)) return stats;
  const out = await indexGit(repo, files.index).output(['diff-index', '--cached', '--numstat', '-z', '-M', head.tree]);
  const fields = out.split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(fields[i]);
    if (!match) continue;
    let file = match[3];
    if (file === '') {
      file = fields[i + 2];
      i += 2;
    }
    stats.set(file, {
      binary: match[1] === '-',
      added: Number(match[1]) || 0,
      deleted: Number(match[2]) || 0,
    });
  }
  return stats;
}

/** The staged patch of an area (as `git diff --staged` would show it). */
export async function areaDiff(repo, name, head, { stat = false } = {}) {
  const files = filesOf(repo, name);
  if (!existsSync(files.index)) return '';
  return indexGit(repo, files.index).output(
    ['diff-index', '--cached', '-M', ...(stat ? ['--stat'] : ['-p']), head.tree],
    { trim: false },
  );
}

/** Object ids an area references that are missing from the object database (e.g. after gc). */
async function missingObjects(repo, name, head) {
  const files = filesOf(repo, name);
  const changes = await rawChanges(indexGit(repo, files.index), head.tree);
  // Submodule pointers (mode 160000) name commits of the submodule, which never live in
  // this repository's object database: they are not "missing".
  const oids = changes
    .filter((change) => change.after && !change.after.startsWith('160000 '))
    .map((change) => change.after.split(' ')[1])
    .filter((oid) => !/^0+$/.test(oid));
  if (oids.length === 0) return [];
  const result = await repo.git.run(['cat-file', '--batch-check'], { input: `${oids.join('\n')}\n` });
  return result.stdout.split('\n').filter((line) => line.endsWith(' missing'));
}

/**
 * Overview of every staging area: the configured ones and any stored area whose
 * component was removed from the configuration (so staged work is never hidden).
 * Areas are re-based onto HEAD on the way; conflicts are reported, not resolved.
 */
export async function listAreas(repo, config) {
  return withStagingLock(repo, async () => {
    const head = await headInfo(repo);
    const names = [...new Set([...config.areas.map((area) => area.name), ...storedAreas(repo)])];
    const result = [];
    for (const name of names) {
      const configured = config.areas.find((area) => area.name === name) ?? null;
      const entry = { name, area: configured, files: [], conflicts: [], error: null, indexFile: filesOf(repo, name).index };
      try {
        entry.conflicts = (await syncArea(repo, name, head)).conflicts;
        if (!entry.conflicts.length) entry.files = await areaStagedFiles(repo, name, head);
      } catch (error) {
        // One damaged area must not block the others; it is reported, never deleted.
        entry.error = error.message;
      }
      result.push(entry);
    }
    return { head, areas: result };
  });
}

// --- staging ---------------------------------------------------------------------------

/**
 * Stage repository-relative literal paths into one area. With `patch`, Git's own
 * interactive hunk selection runs against the area index.
 */
export async function stageInto(repo, name, paths, { patch = false } = {}) {
  return withStagingLock(repo, async () => {
    const head = await headInfo(repo);
    if (!existsSync(filesOf(repo, name).index)) await createArea(repo, name, head);
    await syncOrThrow(repo, name, head);
    const git = indexGit(repo, filesOf(repo, name).index);
    if (patch) {
      const result = await git.interactive(['--literal-pathspecs', 'add', '--patch', '--', ...paths]);
      if (result.code !== 0) {
        throw new WorkflowError(`"git add --patch" exited with code ${result.code}.`, {
          hint: 'Hunks you already accepted stay staged in this area.',
          exitCode: result.code,
        });
      }
    } else {
      const input = Buffer.from(paths.map((entry) => `${entry}\0`).join(''), 'utf8');
      await check(git, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input });
    }
    await dropIfEmpty(repo, name, head);
  });
}

/** Remove an area's files when it holds no staged change any more. */
async function dropIfEmpty(repo, name, head) {
  const files = filesOf(repo, name);
  if (!existsSync(files.index)) return;
  const meta = readMeta(files.meta);
  if (meta?.base !== head.tree) return;
  const changes = await rawChanges(indexGit(repo, files.index), head.tree);
  if (changes.length === 0) {
    rmSync(files.index, { force: true });
    rmSync(files.meta, { force: true });
  }
}

/**
 * Unstage paths from an area (they return to the area's base, i.e. HEAD), or clear the
 * whole area when `paths` is null. The working tree is never touched; works on an area
 * that is out of date with HEAD too, so conflicts can always be cleared.
 */
export async function unstageFrom(repo, name, paths) {
  return withStagingLock(repo, async () => {
    const files = filesOf(repo, name);
    if (!existsSync(files.index)) return 0;
    if (paths === null) {
      rmSync(files.index, { force: true });
      rmSync(files.meta, { force: true });
      return 1;
    }
    const meta = readMeta(files.meta);
    if (!meta) throw new WorkflowError(`The "${name}" staging area has no readable metadata.`);
    const git = indexGit(repo, files.index);
    const input = Buffer.from(paths.map((entry) => `${entry}\0`).join(''), 'utf8');
    await check(git, ['--literal-pathspecs', 'reset', '-q', meta.base, '--pathspec-from-file=-', '--pathspec-file-nul'], { input });
    await dropIfEmpty(repo, name, await headInfo(repo));
    return paths.length;
  });
}

// --- committing ------------------------------------------------------------------------

/** Stable text for a list of raw changes: which paths, with which staged content. */
const changesKey = (changes) =>
  changes
    .map((change) => `${change.path}\0${change.after ?? '-'}`)
    .sort()
    .join('\n');

/**
 * Fingerprint of what an area holds: its staged changes relative to `head`. The area must be
 * synchronized with `head` (as listAreas leaves it). commitArea compares it after re-basing,
 * so a component commit never includes changes staged after the user reviewed the area.
 */
export async function areaFingerprint(repo, name, head) {
  const files = filesOf(repo, name);
  if (!existsSync(files.index)) return '';
  return changesKey(await rawChanges(indexGit(repo, files.index), head.tree));
}

/**
 * Commit exactly one area. Returns { code, stderr, commit, sharedKept, raced }.
 *
 *   1. refuse during a merge/rebase/cherry-pick/revert (Git would add extra parents);
 *   2. re-base the area onto HEAD (conflicts stop here, nothing changed);
 *   3. `git commit` with GIT_INDEX_FILE = a temporary copy of the area index;
 *   4. on success: clear the area, and bring Git's shared index in line with the new HEAD
 *      for the committed paths, but only where it still matched the old HEAD (so a native
 *      `git status` shows no phantom "undo"; real staged changes there are kept).
 */
export async function commitArea(repo, name, paragraphs, { expected } = {}) {
  return withStagingLock(repo, async () => {
    const operation = getOperationInProgress(repo);
    if (operation) {
      throw new WorkflowError(`A ${operation} is in progress; component commits are refused until it is finished.`, {
        hint: `Finish or abort it with native Git ("command git ${operation === 'am' ? 'am' : operation} --continue" / "--abort"). The staging areas are kept.`,
      });
    }
    const head = await headInfo(repo);
    const files = filesOf(repo, name);
    if (!existsSync(files.index)) {
      throw new WorkflowError(`Nothing is staged in the "${name}" staging area.`);
    }
    await syncOrThrow(repo, name, head);
    const missing = await missingObjects(repo, name, head);
    if (missing.length) {
      throw new WorkflowError(`The "${name}" staging area refers to ${missing.length} object(s) that no longer exist (pruned by "git gc"?).`, {
        hint: `Re-stage the affected files with "git-workflow stage". Missing: ${missing.slice(0, 3).join(', ')}`,
      });
    }
    const changes = await rawChanges(indexGit(repo, files.index), head.tree);
    if (changes.length === 0) {
      await dropIfEmpty(repo, name, head);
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
      copyFileSync(files.index, temp);
      const args = ['commit'];
      for (const paragraph of paragraphs) args.push('-m', paragraph);
      const result = await indexGit(repo, temp).interactive(args);
      if (result.code !== 0) return { code: result.code, stderr: result.stderr };

      const after = await headInfo(repo);
      const parent = (await repo.git.run(['rev-parse', '--verify', '--quiet', `${after.commit}^`])).stdout.trim() || null;
      const raced = parent !== head.commit;

      // The area's changes (and anything a hook added) are now in HEAD.
      rmSync(files.index, { force: true });
      rmSync(files.meta, { force: true });

      // Paths in the commit that were not staged in the area: added by a hook (a formatter
      // run on the whole repository, for example). Reported, so "only <component>" stays true.
      const committed = raced ? [] : await changedBetween(repo, head.tree, after.tree);
      const extra = committed.filter((file) => !staged.has(file)).map((file) => Buffer.from(file, 'latin1').toString('utf8'));

      const { kept: sharedKept, unaligned, reason: unalignedReason } = await alignSharedIndex(repo, head.tree, after.tree);
      return { code: 0, stderr: result.stderr, commit: after.commit, sharedKept, unaligned, unalignedReason, raced, extra };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

/** Raw (latin1) paths that differ between two trees. */
async function changedBetween(repo, oldTree, newTree) {
  const out = await repo.git.output(['diff-tree', '-r', '-z', '--name-only', '--no-renames', oldTree, newTree], {
    encoding: 'buffer',
  });
  return out.toString('latin1').split('\0').filter(Boolean);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Git's own index (.git/index) still describes the old HEAD for the committed paths.
 * Update those entries to the new HEAD where the index matched the old HEAD; keep (and
 * report) entries the user had staged natively. When another process holds index.lock
 * (an IDE, a background "git status"), retry briefly; if it stays locked, report the
 * paths so the user can align them with one command.
 * @returns {Promise<{ kept: string[], unaligned: string[], reason: string | null }>}
 *   reason: 'locked' when index.lock stayed held, else Git's error text.
 */
async function alignSharedIndex(repo, oldTree, newTree) {
  const out = await repo.git.output(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--full-index', oldTree, newTree], {
    encoding: 'buffer',
  });
  const fields = out.toString('latin1').split('\0');
  const toText = (file) => Buffer.from(file, 'latin1').toString('utf8');
  for (let attempt = 1; ; attempt += 1) {
    // Re-read the shared index on every attempt: the process that held index.lock may have
    // staged its own version of a committed path meanwhile, and that must be kept.
    const shared = await listStage(repo.git);
    const updates = new Map();
    const kept = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (!fields[i].startsWith(':')) break;
      const [oldMode, newMode, oldOid, newOid, status] = fields[i].slice(1).split(' ');
      const file = fields[i + 1];
      const before = status === 'A' ? null : `${oldMode} ${oldOid} 0`;
      const now = shared.get(file) ?? null;
      if (now === before) updates.set(file, status === 'D' ? null : `${newMode} ${newOid} 0`);
      else kept.push(toText(file));
    }
    if (updates.size === 0) return { kept, unaligned: [], reason: null };
    try {
      await writeEntries(repo.git, updates);
      return { kept, unaligned: [], reason: null };
    } catch (error) {
      const detail = String(error.stderr ?? error.message ?? '').trim();
      const locked = /index\.lock/.test(detail);
      if (locked && attempt < 15) {
        await sleep(200);
        continue;
      }
      return { kept, unaligned: [...updates.keys()].map(toText), reason: locked ? 'locked' : detail || 'unknown error' };
    }
  }
}
