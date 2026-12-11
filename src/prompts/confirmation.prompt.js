import { select } from '@inquirer/prompts';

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
