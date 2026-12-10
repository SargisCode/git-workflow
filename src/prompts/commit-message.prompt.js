import { checkbox, editor, input, select, Separator } from '@inquirer/prompts';
import { normalizeDescription, validateScope } from '../workflow/commit-builder.js';
import { UserCancelledError } from '../utils/errors.js';
import { renderBox } from '../utils/box.js';
import { confirmYesNo } from './confirmation.prompt.js';
import { selectCommitType } from './commit-type.prompt.js';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const STATUS = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type changed',
};

/** "Staged changes" overview: files per area, as read from the index. */
export function showStagedAnalysis({ logger, analysis }) {
  const lines = ['Staged changes:', ''];
  const width = Math.max(10, ...analysis.present.map((g) => g.area.name.length + 1));
  for (const group of analysis.present) {
    lines.push(`  ${`${group.area.name}:`.padEnd(width)} ${plural(group.files.length, 'file')}`);
  }
  if (analysis.unassigned.length > 0) {
    lines.push(
      `  ${'(none):'.padEnd(width)} ${plural(analysis.unassigned.length, 'file')} outside every area`,
    );
  }
  const counts = {};
  for (const file of analysis.files) counts[file.status] = (counts[file.status] ?? 0) + 1;
  lines.push(
    '',
    Object.entries(counts)
      .map(([code, n]) => `${STATUS[code] ?? code} ${n}`)
      .join(' · '),
  );
  logger.log(renderBox('Create Git Commit', lines));
}

function inconsistencyLines(logger, { selectedArea, outside, partial, groups = [] }) {
  const lines = [];
  if (outside.length === 0 && groups.length > 1) {
    lines.push('The staging area contains changes from several parts of the repository:', '');
    for (const group of groups) lines.push(`  ${group.label}: ${plural(group.count, 'file')}`);
    lines.push('');
  }
  if (outside.length > 0) {
    lines.push(
      `You selected: ${logger.style('bold', selectedArea)}`,
      '',
      'However, the staging area also contains:',
      '',
    );
    for (const file of outside.slice(0, 12)) lines.push(`  ${file}`);
    if (outside.length > 12) lines.push(`  … and ${outside.length - 12} more`);
    lines.push('');
  }
  if (partial.length > 0) {
    lines.push(
      'These staged files also have unstaged changes (only the staged part is committed):',
      '',
    );
    for (const file of partial.slice(0, 12)) lines.push(`  ${file}`);
    if (partial.length > 12) lines.push(`  … and ${partial.length - 12} more`);
    lines.push('');
  }
  if (outside.length > 0 || groups.length > 1) {
    lines.push('Git commits everything that is staged, unless you choose a part of it below.');
  }
  return lines;
}

/** Non-interactive form: print the warning only. */
export function showInconsistencies({ logger, ...details }) {
  logger.log(renderBox('Warning', inconsistencyLines(logger, details)));
}

/**
 * What to commit when the index holds more than the latest selection, or several areas.
 * @returns {Promise<'only-last' | 'choose' | 'continue' | 'review' | 'cancel'>}
 */
export async function reviewInconsistencies({ logger, ...details }) {
  showInconsistencies({ logger, ...details });
  const { selectedArea, outside, groups = [], total, lastCount } = details;
  const mixed = outside.length > 0 || groups.length > 1;
  const choices = [];
  if (outside.length > 0 && lastCount > 0) {
    choices.push({
      name: `Commit only "${selectedArea}" (${plural(lastCount, 'file')}); the other ${plural(outside.length, 'file')} stay staged`,
      value: 'only-last',
    });
  }
  if (mixed) choices.push({ name: 'Choose what to commit…', value: 'choose' });
  choices.push(
    {
      name: mixed && total ? `Commit everything staged (${plural(total, 'file')})` : 'Continue',
      value: 'continue',
    },
    { name: 'Review staged changes', value: 'review' },
    { name: 'Cancel (nothing is committed; the index is unchanged)', value: 'cancel' },
  );
  return select({ message: 'What do you want to commit?', choices, loop: false });
}

/**
 * Pick the staged files to commit, grouped by area. Unselected files stay staged.
 * @returns {Promise<string[]>} Paths (path.text) of the files to commit.
 */
export async function selectCommitFiles({ logger, analysis, preselected = [] }) {
  const checked = new Set(preselected);
  const choices = [];
  const seen = new Set();
  const add = (label, files) => {
    const fresh = files.filter((file) => !seen.has(file.path.text));
    if (fresh.length === 0) return;
    choices.push(new Separator(logger.style('bold', `── ${label}`)));
    for (const file of fresh) {
      seen.add(file.path.text);
      const from = file.originalPath ? `${file.originalPath.text} → ` : '';
      choices.push({
        name: `${(STATUS[file.status] ?? file.status).padEnd(9)} ${from}${file.path.text}`,
        short: file.path.text,
        value: file.path.text,
        checked: checked.has(file.path.text),
      });
    }
  };
  for (const group of analysis.present) add(group.area.name, group.files);
  add('outside every area', analysis.unassigned);
  return checkbox({
    message: 'Files to commit (space: toggle, a: all, i: invert, enter: confirm):',
    choices,
    pageSize: Math.min(choices.length, 20),
    loop: false,
  });
}

/** Full list of staged files with status, area and line counts. */
export function showStagedFiles({ logger, files, numstat, partial }) {
  const partialSet = new Set(partial);
  logger.log('');
  for (const file of files) {
    const stat = numstat.get(file.path.text);
    const lines = stat ? (stat.binary ? 'binary' : `+${stat.added} -${stat.deleted}`) : '';
    const from = file.originalPath ? `${file.originalPath.text} → ` : '';
    logger.log(
      `  ${(STATUS[file.status] ?? file.status).padEnd(12)} ${from}${file.path.text}  ${logger.style('dim', `${lines}  [${file.areas.join(', ') || 'no area'}]${partialSet.has(file.path.text) ? '  + unstaged changes' : ''}`)}`,
    );
  }
  logger.log('');
}

/** Ask for the description only; type and scope are added automatically. */
export async function inputDescription({ logger, type, scope, validate, defaultValue }) {
  logger.log(`Selected type: ${logger.style('bold', type)}`);
  logger.log(`Scope:         ${scope ? logger.style('bold', scope) : '(none)'}`);
  const value = await input({
    message: 'Enter commit description:',
    default: defaultValue,
    validate: (text) => validate(text) ?? true,
  });
  return normalizeDescription(value);
}

/** Box with the final message. */
export function showCommitPreview({ logger, draft, message, signing }) {
  const lines = [`Type:  ${draft.type}`, `Scope: ${draft.scope ?? '(none)'}`];
  if (draft.breaking) lines.push(`Breaking change: yes`);
  if (signing) lines.push(`Signing: ${signing} (commit.gpgsign)`);
  lines.push(
    '',
    'Description:',
    normalizeDescription(draft.description),
    '',
    'Final commit message:',
    '',
  );
  for (const line of message.text.split('\n')) lines.push(logger.style('bold', line));
  logger.log(renderBox('Commit Preview', lines));
}

/** @returns {Promise<'yes' | 'edit' | 'cancel'>} */
export async function confirmCommit() {
  return select({
    message: 'Create commit?',
    choices: [
      { name: 'Yes', value: 'yes' },
      {
        name: 'Edit message',
        value: 'edit',
        description: 'Description, breaking change, body, footer, scope or type',
      },
      { name: 'Cancel', value: 'cancel' },
    ],
    default: 'yes',
  });
}

/** Let the user change parts of the draft; returns the updated draft. */
export async function editDraft({ logger, draft, config, validateDescription }) {
  const field = await select({
    message: 'What do you want to change?',
    choices: [
      { name: 'Description', value: 'description' },
      {
        name: draft.breaking ? 'Breaking change: unmark' : 'Breaking change: mark with "!"',
        value: 'breaking',
      },
      { name: 'Body (optional, multi-line)', value: 'body' },
      { name: 'Footer (e.g. "Closes #123")', value: 'footer' },
      { name: 'Scope', value: 'scope' },
      { name: 'Type', value: 'type' },
      { name: 'Back to preview', value: 'back' },
    ],
  });

  switch (field) {
    case 'description':
      draft.description = normalizeDescription(
        await input({
          message: 'Enter commit description:',
          default: draft.description,
          validate: (text) => validateDescription(text, draft) ?? true,
        }),
      );
      break;
    case 'breaking':
      draft.breaking = !draft.breaking;
      draft.breakingDescription = draft.breaking
        ? await input({
            message:
              'Describe the breaking change (optional, becomes a "BREAKING CHANGE:" footer):',
            default: draft.breakingDescription,
          })
        : '';
      if (validateDescription(draft.description, draft)) {
        logger.warn('The header is now too long; edit the description.');
      }
      break;
    case 'body': {
      const multiLine = await confirmYesNo('How do you want to write the body?', {
        defaultValue: true,
        yesLabel: 'Open $EDITOR (multi-line)',
        noLabel: 'Type a single paragraph here',
      });
      draft.body = multiLine
        ? await editor({ message: 'Commit body', default: draft.body, waitForUserInput: false })
        : await input({ message: 'Body (leave empty for none):', default: draft.body });
      break;
    }
    case 'footer':
      draft.footer = await input({
        message: 'Footer (leave empty for none):',
        default: draft.footer,
      });
      break;
    case 'scope':
      draft.scope = await selectScope({
        logger,
        kind: 'edit',
        candidates: [],
        others: config.areas,
        unassignedCount: 0,
      });
      break;
    case 'type':
      draft.type = await selectCommitType({
        logger,
        types: config.commit.types,
        allowCustom: config.commit.allowCustomType,
      });
      break;
    default:
      break;
  }
  return draft;
}

/**
 * Ask for the scope when the index does not determine it.
 * @returns {Promise<string | null>} The scope, or null for a scope-less commit.
 */
export async function selectScope({ logger, kind, candidates, others, unassignedCount }) {
  if (kind === 'multiple') {
    logger.log(
      candidates.length > 1
        ? 'Multiple project areas detected.'
        : `Some staged files (${unassignedCount}) are outside every configured area.`,
    );
  } else if (kind === 'unassigned') {
    logger.log('The staged files do not belong to any configured project area.');
  }
  const toChoice = (area) => ({
    name: area.scope === area.name ? area.name : `${area.name} (scope: ${area.scope})`,
    short: area.scope,
    value: `area:${area.name}`,
  });
  const choices = candidates.map(toChoice);
  const rest = kind === 'unassigned' ? [] : others.map(toChoice);
  if (rest.length > 0) {
    if (choices.length > 0) choices.push(new Separator('── other areas ──'));
    choices.push(...rest);
  }
  if (choices.length > 0) choices.push(new Separator());
  choices.push(
    { name: 'custom', value: 'custom', description: 'Type a scope' },
    { name: 'no scope', value: 'none', description: 'e.g. "fix: resolve validation error"' },
    { name: 'cancel', value: 'cancel' },
  );
  const choice = await select({
    message: 'Select commit scope:',
    choices,
    pageSize: Math.min(choices.length, 16),
    loop: false,
  });
  if (choice === 'cancel')
    throw new UserCancelledError('Commit cancelled. Your staged changes are untouched.');
  if (choice === 'none') return null;
  if (choice === 'custom') {
    const value = await input({
      message: 'Scope:',
      validate: (text) =>
        text.trim() === ''
          ? 'Enter a scope, or choose "no scope".'
          : (validateScope(text.trim()) ?? true),
    });
    return value.trim();
  }
  return [...candidates, ...others].find((area) => `area:${area.name}` === choice).scope;
}
