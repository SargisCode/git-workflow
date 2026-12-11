import { checkbox, select, Separator } from '@inquirer/prompts';
import { describeChange } from '../git/status.js';
import { shellQuote } from '../config/repositories.js';
import { renderBox } from '../utils/box.js';
import { confirmYesNo } from './confirmation.prompt.js';

/**
 * Enter with nothing selected keeps the list open with a hint, instead of quietly
 * cancelling: pressing Enter on the highlighted row is a natural first try.
 */
const atLeastOne = (what) => (selection) =>
  selection.length > 0 || `Nothing selected: press space to select a ${what}${what === 'file' ? ' (a: all)' : ''}, then enter. Ctrl+C cancels.`;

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
    new Separator(),
    {
      name: 'Several areas…',
      value: 'several',
      description: 'Pick any combination of areas',
    },
    {
      name: 'Choose files…',
      value: 'files',
      description: 'Pick individual files from any directory',
    },
    {
      name: 'Choose changes (hunks)…',
      value: 'hunks',
      description: 'Pick files, then stage chosen hunks with git add --patch',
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

/** Checkbox of areas with changes. @returns {Promise<string[]>} area names */
export function selectAreas({ logger, areaCounts }) {
  const width = Math.max(8, ...areaCounts.map((item) => item.area.name.length));
  return checkbox({
    message: 'Areas to stage (space: select, enter: confirm):',
    validate: atLeastOne('area'),
    choices: areaCounts.map(({ area, count }) => ({
      name: `${area.name.padEnd(width)}  ${logger.style('dim', plural(count, 'file'))}`,
      short: area.name,
      value: area.name,
    })),
    pageSize: Math.min(areaCounts.length, 15),
    loop: false,
  });
}

/**
 * Checkbox of changed files, grouped by area. @returns {Promise<string[]>} path.text values
 */
export function selectFiles({ logger, tree, files }) {
  const pending = new Set(files.map((entry) => entry.path.text));
  const seen = new Set();
  const choices = [];
  const add = (label, entries) => {
    const fresh = entries.filter((entry) => pending.has(entry.path.text) && !seen.has(entry.path.text));
    if (fresh.length === 0) return;
    choices.push(new Separator(logger.style('bold', `── ${label}`)));
    for (const entry of fresh) {
      seen.add(entry.path.text);
      const partial = entry.x !== '.' && entry.x !== '?' && entry.y !== '.' && entry.kind !== 'untracked';
      choices.push({
        name: `${describeChange(entry).padEnd(9)} ${entry.path.text}${partial ? logger.style('yellow', '  (partially staged: the rest is staged too)') : ''}`,
        short: entry.path.text,
        value: entry.path.text,
      });
    }
  };
  for (const group of tree.byArea) add(group.area.name, group.files);
  add('outside every area', tree.unassigned);
  return checkbox({
    message: 'Files to stage (space: select, a: all, enter: confirm):',
    validate: atLeastOne('file'),
    choices,
    pageSize: Math.min(choices.length, 20),
    loop: false,
  });
}

/** Checkbox of modified tracked files for hunk staging. @returns {Promise<string[]>} */
export function selectHunkFiles({ files }) {
  return checkbox({
    message: 'Files to choose hunks from (space: select, enter: confirm):',
    validate: atLeastOne('file'),
    choices: files.map((file) => ({ name: file, value: file })),
    pageSize: Math.min(files.length, 20),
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
  const shown = paths.slice(0, 8).map(shellQuote).join(' ');
  lines.push('', `Equivalent to: git add -- ${shown}${paths.length > 8 ? ` … (${paths.length} paths)` : ''}`);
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
