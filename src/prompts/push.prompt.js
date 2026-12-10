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

const commits = (count) => `${count} unpushed commit${count === 1 ? '' : 's'}`;

/**
 * "What do you want to push?": every component with unpushed commits, in configuration
 * order, then Cancel. Nothing is pre-selected from the last commit.
 *
 * @param {{ components: { name: string, label: string, count: number, dependencyCount: number,
 *   dependencyGroups: { label: string, count: number }[] }[] }} options
 * @returns {Promise<string>} the component name, or "cancel"
 */
export function selectPushComponent({ components }) {
  const width = Math.max(...components.map((component) => component.label.length));
  const choices = components.map((component) => ({
    name: `${component.label.padEnd(width)}  (${commits(component.count)})`,
    value: component.name,
    description: component.dependencyCount
      ? `Also publishes ${component.dependencyCount} earlier commit(s) it depends on: ${component.dependencyGroups.map((group) => `${group.label} (${group.count})`).join(', ')}`
      : 'Can be pushed on its own: no other unpushed commit comes before it',
  }));
  choices.push({ name: 'Cancel (nothing is pushed)', value: 'cancel' });
  return select({ message: 'What do you want to push?', choices, pageSize: Math.min(choices.length, 15), loop: false });
}

/** What pushing the selected component publishes, and what stays local. */
export function showComponentPushPlan({ logger, plan, destination, remaining }) {
  const lines = [`Selected component: ${plan.label}`, `Destination:        ${destination}`, ''];
  lines.push('Commits to push:', `  - ${plan.label}: ${plan.own.length} commit${plan.own.length === 1 ? '' : 's'}`);
  if (plan.dependencyGroups.length) {
    lines.push('', logger.style('yellow', 'Additional dependent commits (they come first in the branch history,'));
    lines.push(logger.style('yellow', `so Git must publish them too; they become available on ${destination}):`));
    for (const group of plan.dependencyGroups) lines.push(`  - ${group.label}: ${group.count} commit${group.count === 1 ? '' : 's'}`);
  }
  if (plan.shared.length) {
    lines.push('', logger.style('yellow', `Commits of ${plan.label} that also change other components:`));
    for (const { commit, others } of plan.shared) lines.push(`  ${commit.short}  also: ${others.join(', ')}`);
  }
  lines.push('', 'In order:');
  for (const commit of plan.published) {
    const own = plan.own.includes(commit);
    lines.push(`  ${commit.short}  ${own ? '' : logger.style('dim', '(dependency) ')}${commit.subject}`);
  }
  lines.push('', remaining.length ? `Stays unpushed: ${remaining}` : 'No unpushed commits remain afterwards.');
  logger.log(renderBox('Component Push', lines));
}

/** @returns {Promise<boolean>} */
export function confirmComponentPush({ dependencies, count }) {
  return confirmYesNo('Proceed with push?', {
    yesLabel: dependencies ? `Yes, push all required commits (${count})` : `Yes, push (${count} commit${count === 1 ? '' : 's'})`,
    noLabel: 'Cancel',
  });
}
