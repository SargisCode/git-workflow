import { input, select, Separator } from '@inquirer/prompts';
import { TYPE_PATTERN } from '../workflow/commit-builder.js';

/**
 * "Select commit type" menu. A suggestion is moved to the top, labelled and preselected;
 * it is never applied without the user's choice.
 *
 * @param {{ logger: any, types: { type: string, description: string }[],
 *           suggestion?: { type: string, reason: string } | null, allowCustom?: boolean }} options
 */
export async function selectCommitType({ logger, types, suggestion = null, allowCustom = true }) {
  if (suggestion) {
    logger.log(
      `Suggested commit type: ${logger.style('bold', suggestion.type)} ${logger.style('dim', `(${suggestion.reason})`)}`,
    );
  }
  const ordered = suggestion
    ? [
        ...types.filter((t) => t.type === suggestion.type),
        ...types.filter((t) => t.type !== suggestion.type),
      ]
    : types;
  const width = Math.max(...types.map((entry) => entry.type.length), 6) + 3;
  const choices = ordered.map((entry) => ({
    name: `${entry.type.padEnd(width)}${entry.description}${suggestion?.type === entry.type ? logger.style('dim', '  (suggested)') : ''}`,
    short: entry.type,
    value: entry.type,
  }));
  if (allowCustom) {
    choices.push(new Separator(), {
      name: `${'custom'.padEnd(width)}Custom type`,
      short: 'custom',
      value: '\0custom',
    });
  }
  const choice = await select({
    message: 'Select commit type:',
    choices,
    default: suggestion?.type,
    pageSize: Math.min(choices.length, 16),
    loop: false,
  });
  if (choice !== '\0custom') return choice;
  const custom = await input({
    message: 'Custom commit type:',
    validate: (text) =>
      TYPE_PATTERN.test(text.trim()) ? true : 'Use a lowercase word such as "release".',
  });
  return custom.trim();
}
