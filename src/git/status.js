/**
 * Parsing of NUL-delimited Git output.
 *
 * Paths are kept as raw bytes (`raw`) next to a display string (`text`) so that file
 * names which are not valid UTF-8 are passed back to Git byte-for-byte.
 */

/**
 * @typedef {object} GitPath
 * @property {Buffer} raw Exact bytes reported by Git.
 * @property {string} text UTF-8 rendering for display and comparisons.
 */

/**
 * @typedef {object} StatusEntry
 * @property {'changed' | 'renamed' | 'unmerged' | 'untracked' | 'ignored'} kind
 * @property {string} x Index status ("." when unchanged).
 * @property {string} y Working-tree status ("." when unchanged).
 * @property {string} submodule "N..." for regular files, "S<c><m><u>" for submodules.
 * @property {GitPath} path
 * @property {GitPath} [originalPath] Source path of a rename or copy in the index.
 */

/** Split a buffer on NUL bytes; the trailing empty field is dropped. */
export function splitNul(buffer) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0) {
      parts.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buffer.length) parts.push(buffer.subarray(start));
  return parts;
}

const toPath = (raw) => ({ raw: Buffer.from(raw), text: raw.toString('utf8') });

/** Return the remainder of `record` after skipping `count` space-separated fields. */
function afterFields(record, count) {
  let index = 0;
  for (let seen = 0; seen < count; seen += 1) {
    index = record.indexOf(0x20, index);
    if (index === -1) return null;
    index += 1;
  }
  return record.subarray(index);
}

/**
 * Parse `git status --porcelain=v2 -z` output.
 * @param {Buffer} buffer
 * @returns {StatusEntry[]}
 */
export function parseStatusV2(buffer) {
  const records = splitNul(buffer);
  const entries = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.length === 0) continue;
    const type = String.fromCharCode(record[0]);
    const header = record.subarray(0, Math.min(record.length, 64)).toString('latin1').split(' ');

    if (type === '1') {
      // 1 XY sub mH mI mW hH hI path
      const pathBytes = afterFields(record, 8);
      entries.push({
        kind: 'changed',
        x: header[1][0],
        y: header[1][1],
        submodule: header[2],
        path: toPath(pathBytes),
      });
    } else if (type === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
      const pathBytes = afterFields(record, 9);
      const original = records[i + 1] ?? Buffer.alloc(0);
      i += 1;
      entries.push({
        kind: 'renamed',
        x: header[1][0],
        y: header[1][1],
        submodule: header[2],
        path: toPath(pathBytes),
        originalPath: toPath(original),
      });
    } else if (type === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const pathBytes = afterFields(record, 10);
      entries.push({
        kind: 'unmerged',
        x: header[1][0],
        y: header[1][1],
        submodule: header[2],
        path: toPath(pathBytes),
      });
    } else if (type === '?') {
      entries.push({
        kind: 'untracked',
        x: '?',
        y: '?',
        submodule: 'N...',
        path: toPath(record.subarray(2)),
      });
    } else if (type === '!') {
      entries.push({
        kind: 'ignored',
        x: '!',
        y: '!',
        submodule: 'N...',
        path: toPath(record.subarray(2)),
      });
    }
    // Header lines ("# branch.oid ...") are not requested and are ignored if present.
  }
  return entries;
}

/**
 * True when `git add <path>` would change the index for this entry.
 * @param {StatusEntry} entry
 */
export function isStageable(entry) {
  if (entry.kind === 'untracked') return true;
  if (entry.kind !== 'changed' && entry.kind !== 'renamed') return false;
  if (entry.y === '.') return false;
  // A submodule whose only change is dirty content inside it cannot be staged from here.
  if (entry.submodule.startsWith('S') && entry.submodule[1] !== 'C' && entry.y === 'M')
    return false;
  return true;
}

/** True when the entry already has staged changes. */
export function isStaged(entry) {
  return (entry.kind === 'changed' || entry.kind === 'renamed') && entry.x !== '.';
}

/** Human readable description of the working-tree change that would be staged. */
export function describeChange(entry) {
  if (entry.kind === 'untracked') return 'new';
  switch (entry.y) {
    case 'M':
      return entry.submodule.startsWith('S') ? 'submodule' : 'modified';
    case 'D':
      return 'deleted';
    case 'T':
      return 'type changed';
    case 'A':
      return 'added';
    case 'R':
      return 'renamed';
    default:
      return 'changed';
  }
}

/**
 * Read the working tree status for the given pathspecs.
 *
 * @param {import('./repository.js').Repository} repo
 * @param {string[]} pathspecs Pathspecs (with magic) resolved from the repository root.
 * @returns {Promise<StatusEntry[]>}
 */
export async function getStatus(repo, pathspecs = []) {
  const stdout = await repo.git.output(
    ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored=no', '--', ...pathspecs],
    { encoding: 'buffer' },
  );
  return parseStatusV2(stdout);
}

/**
 * Parse `git diff --name-status -z` output.
 * @param {Buffer} buffer
 * @returns {{ status: string, score?: number, path: GitPath, originalPath?: GitPath }[]}
 */
export function parseNameStatus(buffer) {
  const fields = splitNul(buffer);
  const result = [];
  for (let i = 0; i < fields.length; i += 1) {
    const status = fields[i].toString('latin1');
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      result.push({
        status: code,
        score: Number(status.slice(1)) || 0,
        originalPath: toPath(fields[i + 1]),
        path: toPath(fields[i + 2]),
      });
      i += 2;
    } else {
      result.push({ status: code, path: toPath(fields[i + 1]) });
      i += 1;
    }
  }
  return result;
}
