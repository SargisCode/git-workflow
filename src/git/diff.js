import { createHash } from 'node:crypto';
import { GitError } from '../utils/errors.js';
import { splitNul } from './status.js';

/**
 * Line counts per staged file (`git diff --cached --numstat -z -M`).
 * Binary files report `binary: true` and no line counts.
 *
 * @param {import('./repository.js').Repository} repo
 * @returns {Promise<Map<string, { added: number | null, deleted: number | null, binary: boolean }>>}
 */
export async function getStagedNumstat(repo) {
  const stdout = await repo.git.output(['diff', '--cached', '--numstat', '-z', '-M'], {
    encoding: 'buffer',
  });
  const fields = splitNul(stdout);
  const stats = new Map();
  for (let i = 0; i < fields.length; i += 1) {
    const [added, deleted, inlinePath = ''] = fields[i].toString('utf8').split('\t');
    let file = inlinePath;
    if (inlinePath === '') {
      // Rename/copy: "added\tdeleted\t" NUL old NUL new
      file = fields[i + 2]?.toString('utf8') ?? '';
      i += 2;
    }
    const binary = added === '-' && deleted === '-';
    stats.set(file, {
      added: binary ? null : Number(added),
      deleted: binary ? null : Number(deleted),
      binary,
    });
  }
  return stats;
}

/**
 * True when the staged changes consist only of whitespace / blank-line edits.
 * @param {import('./repository.js').Repository} repo
 */
export async function stagedChangesAreWhitespaceOnly(repo) {
  const result = await repo.git.run([
    'diff',
    '--cached',
    '--quiet',
    '--ignore-all-space',
    '--ignore-blank-lines',
  ]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new GitError(`Could not inspect staged changes: ${result.stderr.trim()}`, {
    code: result.code,
  });
}

/**
 * Fingerprint of everything staged: modes, blob ids and paths of the index entries that
 * differ from HEAD. Read-only (no objects are written). Used to make sure the commit
 * contains exactly what was previewed.
 *
 * @param {import('./repository.js').Repository} repo
 */
export async function getIndexFingerprint(repo) {
  const raw = await repo.git.output(
    ['diff', '--cached', '--raw', '-z', '--no-renames', '--full-index', '--ignore-submodules=none'],
    { encoding: 'buffer' },
  );
  return createHash('sha256').update(raw).digest('hex');
}
