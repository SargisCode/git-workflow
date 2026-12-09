import path from 'node:path';
import { displayPath } from '../config/home.js';
import { getCurrentBranch, getHeadCommit } from '../git/repository.js';
import { getAheadBehind, getUpstream } from '../git/remote.js';
import { isStaged } from '../git/status.js';
import { loadState } from '../state/manager.js';
import { validateState } from '../state/validator.js';
import { ExitCode } from '../utils/errors.js';
import { analyzeWorkingTree } from '../workflow/area-detector.js';

/** Count staged / unstaged / untracked entries. */
export function countEntries(entries) {
  return {
    staged: entries.filter(isStaged).length,
    unstaged: entries.filter(
      (e) => (e.kind === 'changed' || e.kind === 'renamed' || e.kind === 'unmerged') && e.y !== '.',
    ).length,
    untracked: entries.filter((e) => e.kind === 'untracked').length,
  };
}

/**
 * git-workflow status: repository, branch, upstream and changes per area. Read-only.
 * @param {import('./add.js').CommandContext} context
 */
export async function runStatus({ repo, config, configSource, configFile, logger }) {
  const branch = await getCurrentBranch(repo);
  const upstream = branch ? await getUpstream(repo) : null;
  const counts = upstream ? await getAheadBehind(repo) : null;

  logger.log(`Repository: ${path.basename(repo.root)}  (${repo.root})`);
  logger.log(`Branch:     ${branch ?? '(detached HEAD)'}`);
  if (!branch) logger.log('Upstream:   —');
  else if (!upstream) logger.log('Upstream:   (not configured; "git push" will offer to set it)');
  else {
    const state =
      counts.ahead && counts.behind
        ? `diverged: ${counts.ahead} ahead, ${counts.behind} behind`
        : counts.ahead
          ? `${counts.ahead} ahead`
          : counts.behind
            ? `${counts.behind} behind`
            : 'up to date';
    logger.log(`Upstream:   ${upstream} (${state}, as of the last fetch)`);
  }
  logger.log(
    `Config:     ${configFile ? displayPath(configFile) : 'none: not registered (git-workflow repo register)'}${configSource === 'detected' ? ' (areas detected from the layout)' : ''}`,
  );
  logger.log('');

  const tree = await analyzeWorkingTree(repo, config.areas);
  const rows = tree.byArea.map(({ area, files }) => [area.name, countEntries(files)]);
  if (tree.unassigned.length > 0) rows.push(['(outside areas)', countEntries(tree.unassigned)]);
  rows.push(['total', countEntries(tree.files)]);
  const width = Math.max(...rows.map(([name]) => name.length));
  logger.log(`${'Area'.padEnd(width)}  staged  unstaged  untracked`);
  for (const [name, c] of rows) {
    logger.log(
      `${name.padEnd(width)}  ${String(c.staged).padStart(6)}  ${String(c.unstaged).padStart(8)}  ${String(c.untracked).padStart(9)}`,
    );
  }

  const verdict = validateState(loadState(repo), {
    repositoryId: repo.id,
    branch,
    head: await getHeadCommit(repo),
    config,
  });
  logger.log('');
  logger.log(
    verdict.valid
      ? `Last "git add ." selection: ${verdict.state.area}`
      : `Last "git add ." selection: none (${verdict.message})`,
  );
  return ExitCode.OK;
}
