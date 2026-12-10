import { select, Separator } from '@inquirer/prompts';
import { renderBox } from '../utils/box.js';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed' };

function describe(entry) {
  if (entry.conflicts) return 'out of date with HEAD (re-stage first)';
  return entry.count ? plural(entry.count, 'staged file') : 'No staged changes';
}

/**
 * "Component Commit Manager": every staging area with its number of staged files.
 * @returns {Promise<string>} the component name, or "cancel"
 */
export async function selectComponent({ logger, areas, sharedCount = 0 }) {
  const width = Math.max(8, ...areas.map((entry) => entry.name.length));
  const lines = ['Available staging areas:', ''];
  areas.forEach((entry, index) => {
    lines.push(`  [${index + 1}] ${entry.name.padEnd(width)}  ${describe(entry)}`);
  });
  if (sharedCount) {
    lines.push('', `Git's shared index: ${plural(sharedCount, 'staged file')} (not part of any component)`);
  }
  logger.log(renderBox('Component Commit Manager', lines));
  const choices = areas.map((entry) => ({
    name: `${entry.name.padEnd(width)}  ${logger.style('dim', describe(entry))}`,
    short: entry.name,
    value: entry.name,
    disabled: entry.count === 0 || entry.conflicts ? true : false,
  }));
  choices.push(new Separator(), { name: 'cancel', value: 'cancel' });
  return select({
    message: 'Select a component to commit:',
    choices,
    pageSize: Math.min(choices.length, 15),
    loop: false,
  });
}

/** Staged files of the chosen component, with line counts. */
export function showComponentReview({ logger, name, files, numstat, others }) {
  const lines = [];
  for (const file of files) {
    const stat = numstat.get(file.path.text);
    const counts = stat ? (stat.binary ? 'binary' : `+${stat.added} -${stat.deleted}`) : '';
    const from = file.originalPath ? `${file.originalPath.text} → ` : '';
    lines.push(`  ${(STATUS[file.status] ?? file.status).padEnd(9)} ${from}${file.path.text}  ${logger.style('dim', counts)}`);
  }
  lines.push('', `Only these changes are committed. ${others.length ? `Untouched: ${others.join(', ')}` : ''}`.trimEnd());
  logger.log(renderBox(`${name}: ${plural(files.length, 'staged file')}`, lines));
}

/** @returns {Promise<'commit' | 'diff' | 'back' | 'cancel'>} */
export async function reviewComponent({ logger, ...details }) {
  showComponentReview({ logger, ...details });
  return select({
    message: `Commit the "${details.name}" staging area?`,
    choices: [
      { name: 'Yes, continue with the commit message', value: 'commit' },
      { name: 'Show the full diff', value: 'diff' },
      { name: 'Choose another component', value: 'back' },
      { name: 'Cancel', value: 'cancel' },
    ],
    loop: false,
  });
}
