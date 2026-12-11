import { realpathSync } from 'node:fs';
import path from 'node:path';
import { isGlobPath, plainPath, toPathspec } from '../../utils/paths.js';

/**
 * Warn about area paths that match no file in the repository: a typo, a directory that
 * does not exist yet, or a case difference ("Front/" for front/) that Git's
 * case-sensitive pathspecs never match. Also warn about a glob pattern that is the exact
 * name of a file ("a[1].txt"): it would match other files too.
 *
 * @param {import('../../git/repository.js').Repository | null} repo
 * @param {{ name: string, paths: string[] }[]} areas
 * @param {ReturnType<import('../../utils/logger.js').createLogger>} logger
 */
export async function warnAboutAreaPaths(repo, areas, logger) {
  if (!repo) return;
  const run = async (kind, args) =>
    (await repo.git.run(['ls-files', '-z', kind, ...(kind === '--others' ? ['--exclude-standard'] : []), ...args])).stdout
      .split('\0')
      .filter(Boolean);
  // On a case-insensitive disk, "ls-files --others -- Front/" lists front/a.txt as an
  // untracked "Front/a.txt"; keep only untracked paths whose real spelling matches.
  const spelledAsOnDisk = (file) => {
    try {
      return realpathSync.native(path.join(repo.root, file)) === path.join(realpathSync.native(repo.root), file);
    } catch {
      return false;
    }
  };
  const list = async (args) => [...(await run('--cached', args)), ...(await run('--others', args)).filter(spelledAsOnDisk)];
  for (const area of areas) {
    for (const entry of area.paths) {
      if ((await list(['--', toPathspec(entry)])).length === 0) {
        const icase = await list(['--', toPathspec(entry).replace(/^:\(/, ':(icase,')]);
        const hint = icase.length
          ? ` It matches "${icase[0]}" only when letter case is ignored; Git matches area paths case-sensitively, so check the spelling.`
          : ' (Fine if it is created later.)';
        logger.warn(`Area "${area.name}": path "${entry}" matches no file in the repository.${hint}`);
      } else if (isGlobPath(entry) && !entry.startsWith('glob:') && (await list(['--', `:(top,literal)${plainPath(entry)}`])).length) {
        logger.warn(
          `Area "${area.name}": "${entry}" is the name of a file but is matched as a pattern (it contains * ? or [). Write "literal:${plainPath(entry)}" to match only that file.`,
        );
      }
    }
  }
}
