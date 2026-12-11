import { renderBox } from '../utils/box.js';
import { confirmYesNo } from './confirmation.prompt.js';

/** Show the proposed configuration. */
export function showConfigProposal({ logger, config, file, text, heading = 'Detected project areas:' }) {
  const lines = [heading, ''];
  const entries = Object.entries(config.areas);
  const width = Math.max(8, ...entries.map(([name]) => name.length));
  for (const [name, area] of entries)
    lines.push(`  ${name.padEnd(width)}  ${area.paths.join(', ')}`);
  if (entries.length === 0) lines.push('  (none)');
  lines.push('', `File: ${file}`);
  logger.log(renderBox('Proposed Configuration', lines));
  logger.log(text);
}

export function confirmWriteConfig() {
  return confirmYesNo('Create this repository configuration?', { defaultValue: false });
}

export function confirmMoveRegistration({ name, from, to }) {
  return confirmYesNo(`Move the registration "${name}" from ${from} to ${to}? (The repository is not changed.)`, {
    defaultValue: false,
  });
}

export function confirmUnregister({ name }) {
  return confirmYesNo(`Remove the registration "${name}"? (The repository is not changed.)`, {
    defaultValue: false,
  });
}
