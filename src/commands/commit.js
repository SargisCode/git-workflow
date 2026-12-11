import {
  getIndexFingerprint,
  getStagedNumstat,
  stagedChangesAreWhitespaceOnly,
} from '../git/diff.js';
import {
  createCommit,
  getIdentityProblem,
  getLastCommit,
  getSigningFormat,
  runNative,
} from '../git/commits.js';
import { getCurrentBranch, getHeadCommit, getOperationInProgress } from '../git/repository.js';
import { commitSelected } from '../git/partial-commit.js';
import { areaFingerprint, areaNumstat, commitArea, listAreas, StagingConflictError } from '../staging/isolated.js';
import { getStatus } from '../git/status.js';
import { getUnmergedPaths, hasStagedChanges } from '../git/staging.js';
import { clearState } from '../state/manager.js';
import { shellQuote } from '../config/repositories.js';
import { ExitCode, UsageError, UserCancelledError, WorkflowError } from '../utils/errors.js';
import { analyzeStaged, isPartiallyStaged } from '../workflow/area-detector.js';
import {
  buildCommitMessage,
  validateDescription,
  validateScope,
  validateType,
} from '../workflow/commit-builder.js';
import { suggestCommitType } from '../workflow/commit-suggester.js';
import { resolveScope } from '../workflow/scope-resolver.js';
import { selectEntries, subsetAnalysis, toRepoPath } from '../workflow/selection.js';

const CANCELLED = 'Commit cancelled. Your staged changes are untouched.';

/** Stop before any question when Git could not create the commit anyway. */
async function checkPreconditions({ repo, logger }) {
  const unmerged = await getUnmergedPaths(repo);
  if (unmerged.length > 0) {
    throw new WorkflowError(
      `Cannot commit: ${unmerged.length} file(s) have unresolved merge conflicts.`,
      {
        hint: `Resolve them, stage the results with "git add .", then commit. Conflicted: ${unmerged.slice(0, 5).join(', ')}${unmerged.length > 5 ? ', ...' : ''}`,
      },
    );
  }
  if (!(await hasStagedChanges(repo))) {
    throw new WorkflowError('Nothing to commit: there are no staged changes.', {
      hint: 'Stage changes first with "git add .". Unstaged changes are never committed automatically.',
    });
  }
  const identityProblem = await getIdentityProblem(repo);
  if (identityProblem) {
    throw new WorkflowError(`Git has no usable commit identity: ${identityProblem}`, {
      hint: 'Set it yourself, e.g. "git config user.name \'Your Name\'" and "git config user.email you@example.com" (add --global for all repositories). This tool never changes Git configuration.',
    });
  }
  if ((await getCurrentBranch(repo)) === null) {
    logger.warn('HEAD is detached: the new commit will not belong to any branch.');
  }
}

/** Menu value for staged files that belong to no component. */
const NO_COMPONENT = ':no-component';

/**
 * Staged files grouped by component, in configuration order. A file inside several
 * (overlapping) components belongs to the first one; files in no component form one
 * extra group, listed last.
 * @returns {{ name: string, label: string, files: object[] }[]}
 */
export function componentGroups(analysis, config) {
  const groups = [];
  const taken = new Set();
  for (const area of config.areas) {
    const files = analysis.files.filter((file) => file.areas.includes(area.name) && !taken.has(file.path.text));
    for (const file of files) taken.add(file.path.text);
    if (files.length) groups.push({ name: area.name, label: area.name, files });
  }
  const rest = analysis.files.filter((file) => !taken.has(file.path.text));
  if (rest.length) groups.push({ name: NO_COMPONENT, label: '(no component)', files: rest });
  return groups;
}

/**
 * Decide WHAT to commit. Git commits the whole index; when it holds changes of more than
 * one component, the user picks ONE component from the list of every component with
 * staged changes. Nothing is pre-selected from earlier "git add" commands, and nothing is
 * unstaged: the other components simply stay staged.
 *
 * @returns {Promise<Set<string> | null>} path.text of the files to commit, or null for all.
 */
async function chooseContent(context, analysis, options) {
  const { repo, config, ui } = context;
  const all = analysis.files;

  if (options.areas?.length || options.paths?.length) {
    const paths = (options.paths ?? []).map((entry) => toRepoPath(repo, entry));
    const chosen = selectEntries(all, { areas: options.areas, paths }, config);
    if (chosen.length === 0) {
      throw new WorkflowError('No staged changes match the given --area / --path; nothing was committed.', {
        hint: 'See what is staged with "git status" or "git diff --staged --stat".',
      });
    }
    return chosen.length === all.length ? null : new Set(chosen.map((file) => file.path.text));
  }

  const groups = componentGroups(analysis, config);
  if (groups.length > 1) {
    if (options.yes) {
      throw new UsageError(
        `The staged changes belong to ${groups.length} components (${groups.map((group) => group.label).join(', ')}); choose one.`,
        { hint: 'Commit one component with --area <name> (or files with --path <path>); the others stay staged.' },
      );
    }
    const picked = await ui.selectComponent({
      components: groups.map((group) => ({ name: group.name, label: group.label, count: group.files.length })),
    });
    if (picked === 'cancel') throw new UserCancelledError(CANCELLED);
    const group = groups.find((candidate) => candidate.name === picked);
    if (!group) throw new UsageError(`Unknown component "${picked}".`);
    return new Set(group.files.map((file) => file.path.text));
  }

  // One component: commit it. Only warn about files that also have unstaged changes.
  const statusEntries = await getStatus(repo);
  const partial = statusEntries.filter(isPartiallyStaged).map((entry) => entry.path.text);
  if (partial.length === 0) return null;
  const details = { partial };
  if (options.yes) {
    ui.showInconsistencies(details);
    return null;
  }
  for (;;) {
    const decision = await ui.reviewInconsistencies(details);
    if (decision === 'continue') return null;
    if (decision === 'cancel') throw new UserCancelledError(CANCELLED);
    ui.showStagedFiles({ files: all, numstat: await getStagedNumstat(repo), partial });
  }
}

/** Determine the scope from the index; ask whenever it is not unambiguous. */
async function chooseScope({ config, ui, logger }, analysis, options) {
  if (options.noScope) return null;
  if (options.scope !== undefined) {
    const error = validateScope(options.scope);
    if (error) throw new UsageError(error);
    return options.scope || null;
  }
  const resolution = resolveScope(analysis);
  if (resolution.kind === 'detected') {
    logger.info(`Detected scope: ${resolution.scope}`);
    return resolution.scope;
  }
  const others = config.areas.filter(
    (area) => resolution.kind !== 'multiple' || !resolution.candidates.includes(area),
  );
  return ui.selectScope({
    kind: resolution.kind,
    candidates: resolution.kind === 'multiple' ? resolution.candidates : [],
    others,
    unassignedCount:
      resolution.kind === 'multiple' ? resolution.unassignedCount : analysis.files.length,
  });
}

/**
 * Type, description, preview and confirmation: the Conventional Commit message for the
 * files in `analysis`. Shared by the shared-index and the component commit.
 * @returns {Promise<{ message: ReturnType<typeof buildCommitMessage>, signing: string | null }>}
 */
async function composeMessage({ repo, config, ui }, { analysis, scope, whitespaceOnly }, options) {
  const allowCustom = config.commit.allowCustomType;
  let type = options.type;
  if (type === undefined) {
    const suggestion = config.commit.suggestType
      ? suggestCommitType({
          files: analysis.files,
          branch: await getCurrentBranch(repo),
          whitespaceOnly: await whitespaceOnly(),
          types: config.commit.types.map((entry) => entry.type),
        })
      : null;
    type = await ui.selectCommitType({ types: config.commit.types, suggestion, allowCustom });
  }
  const typeError = validateType(type, config.commit.types, { allowCustom });
  if (typeError) throw new UsageError(typeError);
  // The type is always the first question; a scope that cannot be detected from the
  // staged files is asked only after it (as a function, resolved here).
  if (typeof scope === 'function') scope = await scope();

  const draft = {
    type,
    scope,
    description: '',
    breaking: Boolean(options.breaking),
    breakingDescription: options.breakingDescription ?? '',
    body: options.body ?? '',
    footer: options.footer ?? '',
  };
  const validate = (value, current = draft) =>
    validateDescription(value, { ...current, maxHeaderLength: config.commit.maxHeaderLength });

  if (options.message !== undefined) {
    const error = validate(options.message);
    if (error) throw new UsageError(error);
    draft.description = options.message;
  } else {
    draft.description = await ui.inputDescription({
      type,
      scope,
      validate: (value) => validate(value),
    });
  }

  const signing = await getSigningFormat(repo);
  let message;
  for (;;) {
    message = buildCommitMessage(draft, {
      allowedTypes: config.commit.types,
      allowCustomType: allowCustom,
      maxHeaderLength: config.commit.maxHeaderLength,
    });
    ui.showCommitPreview({ draft, message, signing });
    if (options.yes || !config.commit.confirm) break;
    const action = await ui.confirmCommit();
    if (action === 'yes') break;
    if (action === 'cancel') throw new UserCancelledError(CANCELLED);
    Object.assign(
      draft,
      await ui.editDraft({ draft: { ...draft }, config, validateDescription: validate }),
    );
  }

  return { message, signing };
}

/**
 * Interactive replacement for a bare `git commit`.
 *
 * The Git index is the source of truth: the scope is derived from the staged files,
 * not from the previous `git add .` selection.
 *
 * @param {import('./add.js').CommandContext} context
 * @param {{ type?: string, scope?: string, noScope?: boolean, message?: string, body?: string,
 *           footer?: string, breaking?: boolean, breakingDescription?: string, yes?: boolean }} [options]
 */
export async function runCommit(context, options = {}) {
  const { repo, config, ui, logger } = context;

  const operation = getOperationInProgress(repo);
  if (operation === 'merge' || operation === 'cherry-pick' || operation === 'revert') {
    const unmerged = await getUnmergedPaths(repo);
    if (unmerged.length === 0) {
      logger.info(
        `A ${operation} is in progress; handing over to native "git commit" so Git can use the message it prepared.`,
      );
      const result = await runNative(repo, ['commit']);
      if (result.code === 0) clearState(repo);
      return result.code;
    }
  }

  if (config.staging?.mode === 'isolated') return runComponentCommit(context, options);

  await checkPreconditions(context);
  const fingerprint = await getIndexFingerprint(repo);

  const staged = await analyzeStaged(repo, config.areas);
  ui.showStagedAnalysis({ analysis: staged });
  const keep = await chooseContent(context, staged, options);
  // From here on, only the files that will be committed count (scope, type suggestion).
  const analysis = keep ? subsetAnalysis(staged, keep) : staged;
  if (keep) {
    logger.info(
      `Committing ${analysis.files.length} of ${staged.files.length} staged files; the other ${staged.files.length - analysis.files.length} stay staged:`,
    );
    for (const file of analysis.files) logger.log(`    ${file.path.text}`);
  }

  const { message, signing } = await composeMessage(
    context,
    {
      analysis,
      scope: () => chooseScope(context, analysis, options),
      whitespaceOnly: () => stagedChangesAreWhitespaceOnly(repo),
    },
    options,
  );

  if ((await getIndexFingerprint(repo)) !== fingerprint) {
    throw new WorkflowError(
      'The staged changes were modified while the commit was being prepared (another Git process or editor changed the index). Nothing was committed.',
      { hint: 'Review them with "git diff --staged" and run "git commit" again.' },
    );
  }

  const result = keep
    ? await commitSelected(repo, analysis.files, message.paragraphs, { head: await getHeadCommit(repo) })
    : await createCommit(repo, message.paragraphs);
  if (result.code !== 0) {
    const signingFailed = /gpg|sign|ssh-keygen|x509/i.test(result.stderr) && signing;
    throw new WorkflowError(`Git did not create the commit (exit code ${result.code}).`, {
      hint: signingFailed
        ? 'Signing failed (commit.gpgsign is on). Check your signing key / agent, then run "git commit" again. Your staged changes are preserved.'
        : 'Your staged changes are preserved. If a hook rejected the commit, fix the reported problem and run "git commit" again.',
      exitCode: result.code,
    });
  }

  clearState(repo);
  const last = await getLastCommit(repo);
  logger.success(`Created commit ${last ? `${last.sha}: ` : ''}${message.header}`);
  if (keep) {
    const remaining = staged.files.length - analysis.files.length;
    logger.info(`${remaining} other staged file(s) are still staged for a later commit.`);
    if (result.synced) {
      logger.info(`A hook changed ${result.synced} index entr${result.synced === 1 ? 'y' : 'ies'}; the index was updated to match the commit.`);
    }
  }
  logger.hint('Next: git push');
  return ExitCode.OK;
}

/**
 * Component Commit Manager (staging.mode = isolated): choose ONE component staging area,
 * review it, write the message, and commit exactly that area. Every other staging area,
 * Git's shared index and the working tree stay as they are.
 *
 * @param {import('./add.js').CommandContext} context
 * @param {object} options
 */
async function runComponentCommit(context, options) {
  const { repo, config, ui, logger } = context;
  if (options.paths?.length) {
    throw new UsageError('--path is not used with isolated staging areas: a commit takes one whole component.', {
      hint: 'Commit a component with --area <component>; move files between components with "git-workflow unstage" and "git-workflow stage".',
    });
  }
  if ((options.areas?.length ?? 0) > 1) {
    throw new UsageError('Commit one component at a time (--area given more than once).');
  }
  const identityProblem = await getIdentityProblem(repo);
  if (identityProblem) {
    throw new WorkflowError(`Git has no usable commit identity: ${identityProblem}`, {
      hint: 'Set user.name and user.email (git config). This tool never changes Git configuration.',
    });
  }

  const { head, areas } = await listAreas(repo, config);
  // What each area holds now, as it is shown: the commit is refused if that changes before
  // it is created (another terminal staging into the same component meanwhile).
  const fingerprints = new Map();
  for (const entry of areas) {
    if (entry.files.length && !entry.error) fingerprints.set(entry.name, await areaFingerprint(repo, entry.name, head));
  }
  const shared = await hasStagedChanges(repo);
  const sharedCount = shared
    ? (await repo.git.output(['diff', '--cached', '--name-only', '-z'], { trim: false })).split('\0').filter(Boolean).length
    : 0;
  // Only components with staged changes are offered; ones that cannot be committed right
  // now (out of date with HEAD, unreadable) are listed but disabled, with the reason.
  const components = areas
    .filter((entry) => entry.files.length || entry.conflicts.length || entry.error)
    .map((entry) => ({
      name: entry.name,
      label: entry.name,
      count: entry.files.length,
      disabled: entry.error ? 'unreadable (see git-workflow staged)' : entry.conflicts.length ? 'out of date with HEAD (see git-workflow staged)' : false,
    }));
  if (!options.areas?.length && !areas.some((entry) => entry.files.length > 0)) {
    const stale = areas.filter((entry) => entry.conflicts.length);
    throw new WorkflowError(
      stale.length
        ? `No component can be committed: ${stale.map((entry) => entry.name).join(', ')} ${stale.length === 1 ? 'is' : 'are'} out of date with HEAD.`
        : 'Nothing is staged in any component staging area.',
      {
        hint: stale.length
          ? 'See "git-workflow staged" for the conflicting paths.'
          : `Stage changes with "git add <path>" (or "git-workflow stage <path>").${sharedCount ? ` Git's shared index has ${sharedCount} staged file(s); commit those with native "command git commit".` : ''}`,
      },
    );
  }

  const chosen = options.areas?.[0] ?? (await ui.selectComponent({ components }));
  if (chosen === 'cancel') throw new UserCancelledError(CANCELLED);
  const entry = areas.find((candidate) => candidate.name === chosen);
  if (!entry) {
    throw new UsageError(`Unknown component "${chosen}".`, {
      hint: `Components: ${areas.map((candidate) => candidate.name).join(', ')}.`,
    });
  }
  if (entry.error) throw new WorkflowError(entry.error, { hint: `The "${entry.name}" staging area was left as it is. See "git-workflow staged".` });
  if (entry.conflicts.length) throw new StagingConflictError(entry.name, entry.conflicts);
  if (entry.files.length === 0) throw new WorkflowError(`Nothing is staged in the "${entry.name}" staging area.`);
  ui.showComponentReview({
    name: entry.name,
    files: entry.files,
    numstat: await areaNumstat(repo, entry.name, head),
    others: areas
      .filter((candidate) => candidate !== entry && candidate.files.length)
      .map((candidate) => `${candidate.name} (${candidate.files.length})`),
  });

  const files = entry.files.map((file) => ({ ...file, areas: [entry.name] }));
  const group = entry.area ? [{ area: entry.area, files }] : [];
  const analysis = { files, byArea: group, present: group, unassigned: entry.area ? [] : files };
  let scope;
  if (options.noScope) scope = null;
  else if (options.scope !== undefined) {
    const error = validateScope(options.scope);
    if (error) throw new UsageError(error);
    scope = options.scope || null;
  } else scope = entry.area?.scope ?? entry.name;
  if (scope) logger.info(`Scope: ${scope}`);

  const { message, signing } = await composeMessage(
    context,
    { analysis, scope, whitespaceOnly: async () => false },
    options,
  );

  const result = await commitArea(repo, entry.name, message.paragraphs, { expected: fingerprints.get(entry.name) });
  if (result.code !== 0) {
    const signingFailed = /gpg|sign|ssh-keygen|x509/i.test(result.stderr) && signing;
    throw new WorkflowError(`Git did not create the commit (exit code ${result.code}).`, {
      hint: signingFailed
        ? `Signing failed (commit.gpgsign is on). The "${entry.name}" staging area is unchanged.`
        : `The "${entry.name}" staging area is unchanged. If a hook rejected the commit, fix the problem and run "git commit" again.`,
      exitCode: result.code,
    });
  }
  clearState(repo);
  const last = await getLastCommit(repo);
  logger.success(`Created commit ${last ? `${last.sha}: ` : ''}${message.header}`);
  logger.info(`Committed only the "${entry.name}" staging area; it is now empty.`);
  const remaining = areas.filter((candidate) => candidate !== entry && candidate.files.length);
  if (remaining.length) {
    logger.info(`Still staged: ${remaining.map((candidate) => `${candidate.name} (${candidate.files.length})`).join(', ')}`);
  }
  if (result.raced) {
    logger.warn('HEAD moved while the commit was being created (another Git process committed). Check "git log --stat -2": the new commit may revert that change.');
  }
  if (result.extra?.length) {
    logger.warn(
      `A hook added ${result.extra.length} file(s) that were not in the "${entry.name}" staging area to this commit: ${result.extra.slice(0, 5).join(', ')}${result.extra.length > 5 ? ', …' : ''}`,
    );
    logger.hint('Check them with "git show --stat HEAD". To undo, create a new commit; history is never rewritten.');
  }
  if (result.unaligned?.length) {
    const quoted = result.unaligned.map(shellQuote).join(' ');
    const locked = !result.unalignedReason || result.unalignedReason === 'locked';
    const cause = locked ? 'another Git process holds .git/index.lock' : result.unalignedReason;
    logger.warn(
      `The commit was created, but Git's shared index could not be updated (${cause}), so "git status" shows ${result.unaligned.length} committed path(s) as a staged undo.`,
    );
    // --literal-pathspecs: a file named "a[1].txt" must not also reset "a1.txt". It also
    // turns off ":(top)", so -C <root> makes the root-relative paths work from any directory.
    logger.hint(
      `${locked ? 'When the other process is done' : 'Once the problem is fixed'}, align them with: command git -C ${shellQuote(repo.root)} --literal-pathspecs reset -q -- ${quoted}`,
    );
  }
  if (result.sharedKept?.length) {
    logger.warn(`Git's shared index had its own staged version of ${result.sharedKept.length} committed path(s); it was kept: ${result.sharedKept.slice(0, 5).join(', ')}`);
  }
  logger.hint('Next: git commit (another component) or git push');
  return ExitCode.OK;
}
