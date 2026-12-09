import { select } from '@inquirer/prompts';
import { renderBox } from '../utils/box.js';
import { confirmYesNo } from './confirmation.prompt.js';

/** Box describing where the push goes. */
export function showPushSummary({
  logger,
  branch,
  remote,
  url,
  upstream,
  destination,
  ahead,
  behind,
}) {
  const row = (label, value) => `${`${label}:`.padEnd(17)}${value}`;
  const lines = [
    row('Branch', branch),
    row('Remote', `${remote ?? '(unknown)'}${url ? `  ${logger.style('dim', url)}` : ''}`),
    row('Upstream', upstream ?? logger.style('yellow', '(not configured)')),
  ];
  if (destination && destination !== upstream) lines.push(row('Destination', destination));
  if (ahead !== null && ahead !== undefined) lines.push(row('Commits to push', String(ahead)));
  if (behind) lines.push(logger.style('yellow', row('Behind upstream', String(behind))));
  if (ahead && behind) lines.push('', logger.style('red', 'Local and remote have diverged.'));
  logger.log(renderBox('Git Push', lines));
}

export function confirmPush() {
  return confirmYesNo('Push changes?');
}

export function confirmSetUpstream({ remote, branch }) {
  return confirmYesNo(`The branch has no upstream. Push and track it as ${remote}/${branch}?`, {
    yesLabel: `Yes (git push --set-upstream ${remote} HEAD)`,
    noLabel: 'No',
  });
}

export function selectRemote({ remotes, defaultValue }) {
  return select({
    message: 'Select the remote to push to:',
    choices: remotes.map((name) => ({ name, value: name })),
    default: defaultValue,
  });
}
