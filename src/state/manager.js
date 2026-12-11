import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WorkflowHome } from '../config/home.js';

/** Bump when the stored shape changes; older files are then ignored. */
export const STATE_VERSION = 1;

/** Selections untouched for this long are deleted (their repositories may be gone). */
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The selection is stored outside the repository, in ~/.git-workflow/state/<id>.json,
 * where <id> is a hash of the shared Git directory and the worktree root:
 *
 *   - nothing is ever written into the repository or its .git directory,
 *   - each repository and each worktree has its own file,
 *   - a copied or moved repository does not inherit a selection.
 *
 * Only non-sensitive metadata is stored: area name, scope, branch, HEAD id and time.
 *
 * @param {import('../git/repository.js').Repository} repo
 */
export function statePath(repo) {
  return path.join(new WorkflowHome(repo.git?.env ?? process.env).stateDir, `${repo.id}.json`);
}

/** Remove selections nobody has touched for 30 days. Best effort, never throws. */
function pruneOldStates(directory, keep, now = Date.now()) {
  try {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      if (file === keep || !/^[0-9a-f]{64}\.json$/.test(name)) continue;
      if (now - statSync(file).mtimeMs > PRUNE_AFTER_MS) rmSync(file, { force: true });
    }
  } catch {
    // pruning is housekeeping only
  }
}

/**
 * @typedef {object} WorkflowState
 * @property {number} version
 * @property {string} repositoryId
 * @property {string | null} branch Branch name, or null for a detached HEAD.
 * @property {string | null} head Commit id of HEAD when the area was staged.
 * @property {string} area Area name, or "all".
 * @property {string | null} scope Commit scope, or null when none applies.
 * @property {number} fileCount Number of files staged by that selection.
 * @property {string} createdAt ISO timestamp.
 */

/**
 * @param {Omit<WorkflowState, 'version' | 'createdAt'>} fields
 * @param {Date} [now]
 * @returns {WorkflowState}
 */
export function createState(fields, now = new Date()) {
  return {
    version: STATE_VERSION,
    repositoryId: fields.repositoryId,
    branch: fields.branch ?? null,
    head: fields.head ?? null,
    area: fields.area,
    scope: fields.scope ?? null,
    fileCount: fields.fileCount ?? 0,
    // Optional: the exact files of the selection (several areas, picked files or hunks).
    ...(fields.paths ? { paths: fields.paths, label: fields.label ?? null } : {}),
    createdAt: now.toISOString(),
  };
}

/**
 * Write the state atomically (temp file + rename) with owner-only permissions.
 * @param {import('../git/repository.js').Repository} repo
 * @param {WorkflowState} state
 */
export function saveState(repo, state) {
  const file = statePath(repo);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  pruneOldStates(path.dirname(file), file);
}

/**
 * @param {import('../git/repository.js').Repository} repo
 * @returns {{ status: 'missing' } | { status: 'corrupt', error: string } | { status: 'ok', state: unknown }}
 */
export function loadState(repo) {
  let text;
  try {
    text = readFileSync(statePath(repo), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt', error: error.message };
  }
  try {
    return { status: 'ok', state: JSON.parse(text) };
  } catch (error) {
    return { status: 'corrupt', error: error.message };
  }
}

/**
 * Remove the saved selection. Safe to call when nothing is stored.
 * @param {import('../git/repository.js').Repository} repo
 */
export function clearState(repo) {
  rmSync(statePath(repo), { force: true });
}
