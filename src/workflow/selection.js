import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

function realpathOrSelf(file) {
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

export function pathMatches(file, wanted) {
  return wanted === '' || file === wanted || file.startsWith(`${wanted}/`);
}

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

export function selectionLabel({ areas = [], files = [] }) {
  if (areas.length > 0) return areas.join(' + ');
  return files.length === 1 ? files[0] : `${files.length} files`;
}
