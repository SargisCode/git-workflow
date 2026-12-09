import path from 'node:path';

const GLOB_CHARS = /[*?[]/;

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

/** True when a configured path contains glob characters. */
export function isGlobPath(value) {
  return GLOB_CHARS.test(value);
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
  const cleaned = value.replace(/^(\.\/)+/, '');
  return isGlobPath(cleaned) ? `:(top,glob)${cleaned}` : `:(top,literal)${cleaned}`;
}

/** Pathspec that matches the whole repository from any directory. */
export const WHOLE_REPOSITORY_PATHSPEC = ':(top)';

/**
 * True when `prefix` (a Git `--show-prefix` value such as "apps/frontend/src/") lies
 * inside the configured path.
 */
export function prefixIsInside(prefix, configuredPath) {
  if (!prefix || isGlobPath(configuredPath)) return false;
  const base = configuredPath.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  return prefix === `${base}/` || prefix.startsWith(`${base}/`);
}
