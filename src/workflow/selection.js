import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

/**
 * Selecting a part of the changes by area name or by path. Generic: any directory or
 * file of the repository can be selected; nothing is tied to particular names.
 */

function realpathOrSelf(file) {
  // A deleted file has no real path; resolve its parent directory instead.
  for (let current = file, rest = ''; ; ) {
    if (existsSync(current)) {
      try {
        return path.join(realpathSync(current), rest);
      } catch {
        return file;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return file;
    rest = path.join(path.basename(current), rest);
    current = parent;
  }
}

/**
 * Turn a path typed by the user (relative to the current directory, or absolute) into a
 * repository-relative path with "/" separators and no trailing slash ("" = the root).
 * @param {{ root: string, prefix: string }} repo
 * @param {string} input
 */
export function toRepoPath(repo, input) {
  const absolute = path.resolve(repo.root, repo.prefix, input);
  let relative = path.relative(repo.root, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    relative = path.relative(repo.root, realpathOrSelf(absolute));
  }
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new UsageError(`"${input}" is outside the repository (${repo.root}).`);
  }
  return relative.split(path.sep).join('/');
}

/** Is `file` the path itself or inside the directory `wanted`? */
export function pathMatches(file, wanted) {
  return wanted === '' || file === wanted || file.startsWith(`${wanted}/`);
}

/**
 * Entries selected by area names and/or paths (union). Renamed entries match by their
 * new or their original path.
 *
 * @template {{ path: { text: string }, originalPath?: { text: string }, areas: string[] }} T
 * @param {T[]} files
 * @param {{ areas?: string[], paths?: string[] }} selection paths already repository-relative
 * @param {{ areas: { name: string }[] }} config
 * @returns {T[]}
 */
export function selectEntries(files, { areas = [], paths = [] }, config) {
  for (const name of areas) {
    if (!config.areas.some((area) => area.name === name)) {
      throw new UsageError(`Unknown project area "${name}".`, {
        hint: `Available areas: ${config.areas.map((area) => area.name).join(', ') || '(none)'}.`,
      });
    }
  }
  return files.filter(
    (file) =>
      file.areas.some((name) => areas.includes(name)) ||
      paths.some(
        (wanted) =>
          pathMatches(file.path.text, wanted) ||
          (file.originalPath !== undefined && pathMatches(file.originalPath.text, wanted)),
      ),
  );
}

/**
 * The same analysis, restricted to the files whose path.text is in `keep`.
 * @template {import('./area-detector.js').AreaAnalysis<any>} A
 * @param {A} analysis
 * @param {Set<string>} keep
 * @returns {A}
 */
export function subsetAnalysis(analysis, keep) {
  const kept = (files) => files.filter((file) => keep.has(file.path.text));
  const byArea = analysis.byArea.map((group) => ({ area: group.area, files: kept(group.files) }));
  return {
    ...analysis,
    files: kept(analysis.files),
    byArea,
    unassigned: kept(analysis.unassigned),
    present: byArea.filter((group) => group.files.length > 0),
  };
}

/** "frontend", "frontend + backend", "3 files": a short label for a selection. */
export function selectionLabel({ areas = [], files = [] }) {
  if (areas.length > 0) return areas.join(' + ');
  return files.length === 1 ? files[0] : `${files.length} files`;
}
