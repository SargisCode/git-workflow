import { getStatus, isStageable } from '../git/status.js';
import { getStagedFiles } from '../git/staging.js';
import { areaPathspecGroups } from '../utils/paths.js';

/**
 * Maps files to the configured project areas.
 *
 * Membership is decided by Git itself (one pathspec query per area), so the matching
 * rules are exactly Git's: literal paths, directory prefixes and `:(glob)` patterns.
 * A file inside a nested area (front/shared/ within front/) belongs to the nested one only.
 * A file may still belong to several areas when the same path or overlapping globs are
 * configured, or to none.
 */

/**
 * With --untracked-files=all, Git reports an untracked directory only when it is the
 * root of another repository (an embedded repository). Staging it would create a gitlink.
 * @param {import('../git/status.js').StatusEntry} entry
 */
export function isNestedRepository(entry) {
  return entry.kind === 'untracked' && entry.path.text.endsWith('/');
}

/** Working-tree change that `git add` would record (conflicts included, nested repos excluded). */
export function isPending(entry) {
  return (isStageable(entry) || entry.kind === 'unmerged') && !isNestedRepository(entry);
}

/** File with staged changes AND further unstaged changes (e.g. after `git add -p`). */
export function isPartiallyStaged(entry) {
  return (
    (entry.kind === 'changed' || entry.kind === 'renamed') && entry.x !== '.' && entry.y !== '.'
  );
}

/**
 * @template {{ path: { text: string } }} T
 * @typedef {object} AreaAnalysis
 * @property {(T & { areas: string[] })[]} files Every item with the names of its areas.
 * @property {{ area: import('../config/schema.js').Area, files: (T & { areas: string[] })[] }[]} byArea
 *   One entry per configured area, in configuration order.
 * @property {(T & { areas: string[] })[]} unassigned Items outside every area.
 * @property {{ area: import('../config/schema.js').Area, files: (T & { areas: string[] })[] }[]} present
 *   Areas that contain at least one item.
 */

/**
 * Pure grouping step.
 * @template {{ path: { text: string } }} T
 * @param {T[]} items
 * @param {Map<string, Set<string>>} matches Area name → paths Git matched for that area.
 * @param {import('../config/schema.js').Area[]} areas
 * @returns {AreaAnalysis<T>}
 */
export function groupByArea(items, matches, areas) {
  const files = items.map((item) => ({
    ...item,
    areas: areas
      .filter((area) => matches.get(area.name)?.has(item.path.text))
      .map((area) => area.name),
  }));
  const byArea = areas.map((area) => ({
    area,
    files: files.filter((file) => file.areas.includes(area.name)),
  }));
  return {
    files,
    byArea,
    unassigned: files.filter((file) => file.areas.length === 0),
    present: byArea.filter((group) => group.files.length > 0),
  };
}

/**
 * What is in the index right now, per area.
 * @param {import('../git/repository.js').Repository} repo
 * @param {import('../config/schema.js').Area[]} areas
 */
export async function analyzeStaged(repo, areas) {
  const staged = await getStagedFiles(repo);
  const matches = new Map();
  for (const area of areas) {
    const inArea = new Set();
    if (staged.length > 0) {
      for (const pathspecs of areaPathspecGroups(area, areas)) {
        for (const file of await getStagedFiles(repo, pathspecs)) inArea.add(file.path.text);
      }
    }
    matches.set(area.name, inArea);
  }
  return groupByArea(staged, matches, areas);
}

/**
 * Working tree and index status, per area.
 * @param {import('../git/repository.js').Repository} repo
 * @param {import('../config/schema.js').Area[]} areas
 */
export async function analyzeWorkingTree(repo, areas) {
  const entries = await getStatus(repo);
  const matches = new Map();
  for (const area of areas) {
    const inArea = new Set();
    if (entries.length > 0) {
      for (const pathspecs of areaPathspecGroups(area, areas)) {
        for (const entry of await getStatus(repo, pathspecs)) inArea.add(entry.path.text);
      }
    }
    matches.set(area.name, inArea);
  }
  return groupByArea(entries, matches, areas);
}
