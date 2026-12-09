import { select } from '@inquirer/prompts';

/**
 * Yes/No question rendered as a two-item menu (❯ Yes / No), matching the other menus.
 *
 * @param {string} message
 * @param {{ defaultValue?: boolean, yesLabel?: string, noLabel?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function confirmYesNo(
  message,
  { defaultValue = true, yesLabel = 'Yes', noLabel = 'No' } = {},
) {
  return select({
    message,
    choices: [
      { name: yesLabel, value: true },
      { name: noLabel, value: false },
    ],
    default: defaultValue,
  });
}
