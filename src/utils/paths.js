import path from 'node:path';

const GLOB_CHARS = /[*?[]/;

/**
 * A configured path is a glob when it contains *, ? or [, unless it is written as
 * "literal:<path>" (a file whose name contains those characters). "glob:<pattern>" forces a
 * glob.
 */
const KIND_PREFIX = /^(literal|glob):/;

/**
 * Validate a path from the configuration. Paths are always relative to the repository
 * root, use forward slashes, and may not escape the repository.
 *
 * @param {unknown} value
 * @returns {string | null} An error message, or null when valid.
 */
export function validateRepoPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return 'must be a non-empty string';
  if (value !== value.trim()) return 'must not start or end with whitespace';
  // "literal:" / "glob:" only choose how the path is matched: the path after the prefix
  // must satisfy every rule below (an empty one would match the whole repository).
  const prefix = KIND_PREFIX.exec(value)?.[0];
  if (prefix) {
    const inner = value.slice(prefix.length);
    if (inner.trim() === '') return `must name a file or directory after "${prefix}"`;
    return validateRepoPath(inner);
  }
  if (value.includes('\0') || /[\r\n]/.test(value)) return 'must not contain control characters';
  if (value.startsWith('/') || path.isAbsolute(value))
    return 'must be relative to the repository root (no leading "/")';
  if (value.startsWith(':')) return 'must not use Git pathspec magic (leading ":")';
  if (value.includes('\\')) return 'must use forward slashes';
  const segments = value.split('/').filter(Boolean);
  if (segments.some((segment) => segment === '..')) return 'must not contain ".." segments';
  if (segments.length === 0)
    return 'must name a file or directory (use the built-in "all" choice for the whole repository)';
  if (segments.every((segment) => segment === '.'))
    return 'must name a file or directory (use the built-in "all" choice for the whole repository)';
  return null;
}

/** True when a configured path is matched as a glob pattern. */
export function isGlobPath(value) {
  const prefix = KIND_PREFIX.exec(value)?.[1];
  if (prefix) return prefix === 'glob';
  return GLOB_CHARS.test(value);
}

/** The path or pattern itself, without a "literal:" / "glob:" prefix or leading "./". */
export function plainPath(value) {
  return value.replace(KIND_PREFIX, '').replace(/^(\.\/)+/, '');
}

/**
 * Convert a configured repository-relative path into an unambiguous Git pathspec that
 * is resolved from the repository root, regardless of the current directory.
 *
 * Plain paths are literal (no wildcard expansion); paths containing *, ? or [ are globs.
 *
 * @param {string} value
 */
export function toPathspec(value) {
  const cleaned = plainPath(value);
  return isGlobPath(value) ? `:(top,glob)${cleaned}` : `:(top,literal)${cleaned}`;
}

/** The same pathspec, excluding instead of including. */
export const toExcludePathspec = (value) => toPathspec(value).replace(/^:\(([^)]*)\)/, ':($1,exclude)');

/** Is literal path `inner` strictly inside literal directory `outer`? */
function nestedIn(inner, outer) {
  const a = plainPath(inner).replace(/\/+$/, '');
  const b = plainPath(outer).replace(/\/+$/, '');
  return a !== b && a.startsWith(`${b}/`);
}

/**
 * Pathspec queries of one area, with the most specific path winning: inside each of this
 * area's directories, paths of other areas that lie deeper are excluded. With front = front/
 * and shared = front/shared/, front/shared/x belongs to "shared" only; if front also lists
 * front/shared/special.js, that file stays in "front" (its own path is more specific).
 *
 * Git cannot re-include a path after excluding it, so every own path is queried with only
 * the exclusions that lie inside it; a file is in the area when ANY query matches. Paths
 * with the same exclusions share one query. Glob patterns are never nested this way.
 *
 * @param {{ paths: string[] }} area
 * @param {{ paths: string[] }[]} areas all configured areas
 * @returns {string[][]} pathspec lists to query separately
 */
export function areaPathspecGroups(area, areas) {
  const others = areas.filter((other) => other !== area).flatMap((other) => other.paths).filter((entry) => !isGlobPath(entry));
  const groups = new Map();
  for (const own of area.paths) {
    const excluded = isGlobPath(own) ? [] : [...new Set(others.filter((entry) => nestedIn(entry, own)))].sort();
    const key = JSON.stringify(excluded);
    if (!groups.has(key)) groups.set(key, { include: [], excluded });
    groups.get(key).include.push(toPathspec(own));
  }
  return [...groups.values()].map(({ include, excluded }) => [...include, ...excluded.map(toExcludePathspec)]);
}

/** Pathspec that matches the whole repository from any directory. */
export const WHOLE_REPOSITORY_PATHSPEC = ':(top)';

/**
 * True when `prefix` (a Git `--show-prefix` value such as "apps/frontend/src/") lies
 * inside the configured path.
 */
export function prefixIsInside(prefix, configuredPath) {
  if (!prefix || isGlobPath(configuredPath)) return false;
  const base = plainPath(configuredPath).replace(/\/+$/, '');
  return prefix === `${base}/` || prefix.startsWith(`${base}/`);
}
