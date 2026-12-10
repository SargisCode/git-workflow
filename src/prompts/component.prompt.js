import { select } from '@inquirer/prompts';
import { renderBox } from '../utils/box.js';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed' };

/**
 * "What do you want to commit?": every component with staged changes, in configuration
 * order, then Cancel. Nothing is pre-selected from earlier "git add" commands; the
 * cursor simply starts at the top of the list.
 *
 * @param {{ components: { name: string, label: string, count: number, disabled?: string | false }[] }} options
 * @returns {Promise<string>} the component name, or "cancel"
 */
export async function selectComponent({ components }) {
  const choices = components.map((component) => ({
    name: component.label,
    value: component.name,
    description: `${plural(component.count, 'staged file')}; the other components stay staged`,
    disabled: component.disabled || false,
  }));
  choices.push({ name: 'Cancel (nothing is committed; the index is unchanged)', value: 'cancel' });
  return select({
    message: 'What do you want to commit?',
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
