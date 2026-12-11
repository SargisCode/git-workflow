import path from 'node:path';

const GLOB_CHARS = /[*?[]/;

const KIND_PREFIX = /^(literal|glob):/;

export function validateRepoPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return 'must be a non-empty string';
  if (value !== value.trim()) return 'must not start or end with whitespace';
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

export function isGlobPath(value) {
  const prefix = KIND_PREFIX.exec(value)?.[1];
  if (prefix) return prefix === 'glob';
  return GLOB_CHARS.test(value);
}

export function plainPath(value) {
  return value.replace(KIND_PREFIX, '').replace(/^(\.\/)+/, '');
}

export function toPathspec(value) {
  const cleaned = plainPath(value);
  return isGlobPath(value) ? `:(top,glob)${cleaned}` : `:(top,literal)${cleaned}`;
}

export const toExcludePathspec = (value) => toPathspec(value).replace(/^:\(([^)]*)\)/, ':($1,exclude)');

function nestedIn(inner, outer) {
  const a = plainPath(inner).replace(/\/+$/, '');
  const b = plainPath(outer).replace(/\/+$/, '');
  return a !== b && a.startsWith(`${b}/`);
}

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

export const WHOLE_REPOSITORY_PATHSPEC = ':(top)';

export function prefixIsInside(prefix, configuredPath) {
  if (!prefix || isGlobPath(configuredPath)) return false;
  const base = plainPath(configuredPath).replace(/\/+$/, '');
  return prefix === `${base}/` || prefix.startsWith(`${base}/`);
}
