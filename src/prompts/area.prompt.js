import { select } from '@inquirer/prompts';
import { renderBox } from '../utils/box.js';
import { confirmYesNo } from './confirmation.prompt.js';

const PREVIEW_LIMIT = 25;
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** "Git changes detected" box shown before the area menu. */
export function showChangeSummary({ logger, totals, areaCounts, unassignedCount, stagedFiles }) {
  const width = Math.max(10, ...areaCounts.map((item) => item.area.name.length + 1));
  const lines = ['Git changes detected:', ''];
  for (const { area, count } of areaCounts) {
    lines.push(
      `  ${`${area.name}:`.padEnd(width)} ${count > 0 ? plural(count, 'file') : logger.style('dim', '—')}`,
    );
  }
  if (unassignedCount > 0) {
    lines.push(
      `  ${logger.style('dim', `outside areas: ${plural(unassignedCount, 'file')} (only via "all")`)}`,
    );
  }
  const kinds = [
    ['modified', totals.modified],
    ['untracked', totals.untracked],
    ['deleted', totals.deleted],
    ['renamed', totals.renamed],
    ['conflicted', totals.conflicted],
  ].filter(([, count]) => count > 0);
  lines.push(
    '',
    kinds.map(([name, count]) => `${name} ${count}`).join(' · ') || 'no unstaged changes',
  );
  if (totals.staged > 0) {
    lines.push(
      logger.style(
        'yellow',
        `already staged: ${plural(totals.staged, 'file')}${totals.partiallyStaged ? ` (${totals.partiallyStaged} partially)` : ''}`,
      ),
    );
    for (const file of stagedFiles.slice(0, 5)) lines.push(logger.style('dim', `  ${file}`));
    if (stagedFiles.length > 5)
      lines.push(logger.style('dim', `  … and ${stagedFiles.length - 5} more`));
  }
  logger.log(renderBox('Smart Git Workflow', lines));
}

/**
 * "Select project area" menu.
 * @returns {Promise<string>} An area name, "all" or "cancel".
 */
export async function selectArea({ logger, areaCounts, totalCount, defaultValue }) {
  const width = Math.max(8, ...areaCounts.map((item) => item.area.name.length));
  const choices = areaCounts.map(({ area, count }) => ({
    name: `${area.name.padEnd(width)}  ${logger.style('dim', count > 0 ? plural(count, 'file') : 'no changes')}`,
    short: area.name,
    value: area.name,
    description: `${area.description ? `${area.description} · ` : ''}paths: ${area.paths.join(', ')} · scope: ${area.scope}`,
  }));
  choices.push(
    {
      name: `${'all'.padEnd(width)}  ${logger.style('dim', plural(totalCount, 'file'))}`,
      short: 'all',
      value: 'all',
      description: 'Everything in the repository (git add .)',
    },
    { name: 'cancel', value: 'cancel', description: 'Leave the index unchanged' },
  );
  return select({
    message: 'Select project area:',
    choices,
    default: defaultValue,
    pageSize: Math.min(choices.length, 15),
    loop: false,
  });
}

/** The exact files that will be staged. */
export function showStagingPreview({ logger, label, paths, files, partial, stagedOutside }) {
  const width = Math.max(8, ...[...files, ...partial].map((file) => file.change.length));
  const row = (file) =>
    `${logger.style(file.change === 'deleted' ? 'red' : 'green', file.change.padEnd(width))}  ${file.path}`;
  const lines = files.slice(0, PREVIEW_LIMIT).map(row);
  if (files.length > PREVIEW_LIMIT)
    lines.push(logger.style('dim', `… and ${files.length - PREVIEW_LIMIT} more`));
  if (partial.length > 0) {
    lines.push(
      '',
      logger.style('yellow', 'Partially staged (staged part is kept unless you choose otherwise):'),
    );
    for (const file of partial.slice(0, 10)) lines.push(row(file));
  }
  lines.push('', `Equivalent to: git add -- ${paths.join(' ')}`);
  if (stagedOutside.length > 0) {
    lines.push(
      logger.style(
        'yellow',
        `Already staged outside ${label}: ${plural(stagedOutside.length, 'file')} (left as is)`,
      ),
    );
  }
  logger.log(renderBox(`Stage ${label}: ${plural(files.length + partial.length, 'file')}`, lines));
}

/** @returns {Promise<boolean>} true to also stage the remaining changes of partially staged files. */
export function choosePartialHandling({ count }) {
  return confirmYesNo(
    `${plural(count, 'file')} already partially staged. What should happen to their unstaged changes?`,
    {
      defaultValue: false,
      yesLabel: 'Stage them too (the whole file becomes staged)',
      noLabel: 'Leave those files exactly as they are (recommended)',
    },
  );
}

export function confirmStaging({ label, count }) {
  return confirmYesNo(`Stage ${plural(count, 'file')} from ${label}?`);
}
