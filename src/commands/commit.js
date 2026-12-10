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
import { areaDiff, areaNumstat, commitArea, listAreas, StagingConflictError } from '../staging/isolated.js';
import { getStatus } from '../git/status.js';
import { getUnmergedPaths, hasStagedChanges } from '../git/staging.js';
import { clearState, loadState } from '../state/manager.js';
import { validateState } from '../state/validator.js';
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

/**
 * The latest "git add ." selection, if it is still valid: a label and a membership test.
 * @returns {Promise<null | { label: string, includes: (file: { path: { text: string }, areas: string[] }) => boolean }>}
 */
async function lastSelection({ repo, config, logger }) {
  const branch = await getCurrentBranch(repo);
  const head = await getHeadCommit(repo);
  const verdict = validateState(loadState(repo), { repositoryId: repo.id, branch, head, config });
  if (!verdict.valid) {
    if (verdict.reason !== 'missing') {
      logger.info(`Previous "git add ." selection not used: ${verdict.message}`);
    }
    return null;
  }
  if (verdict.area) {
    const name = verdict.area.name;
    return { label: name, includes: (file) => file.areas.includes(name) };
  }
  if (verdict.paths) {
    const paths = new Set(verdict.paths);
    return {
      label: verdict.state.label ?? 'your last selection',
      includes: (file) => paths.has(file.path.text),
    };
  }
  return null;
}

/**
 * Decide WHAT to commit. Git commits the whole index; when the index holds more than the
 * latest selection, or changes from several areas, the user chooses: only the latest
 * selection, a chosen set of files, or everything. Nothing is unstaged: files that are
 * not committed simply stay staged.
 *
 * @returns {Promise<Set<string> | null>} path.text of the files to commit, or null for all.
 */
async function chooseContent(context, analysis, options) {
  const { repo, config, ui, logger } = context;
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

  const last = await lastSelection(context);
  const outside = last ? all.filter((file) => !last.includes(file)) : [];
  const lastFiles = last ? all.filter((file) => last.includes(file)) : [];
  const groups = analysis.present.map((group) => ({ label: group.area.name, count: group.files.length }));
  if (analysis.unassigned.length > 0) {
    groups.push({ label: 'outside every area', count: analysis.unassigned.length });
  }
  const statusEntries = await getStatus(repo);
  const partial = statusEntries.filter(isPartiallyStaged).map((entry) => entry.path.text);

  const details = {
    selectedArea: last?.label ?? null,
    outside: outside.map((file) => file.path.text),
    partial,
    // Several areas staged without a selection that explains them (an area that covers
    // every staged file, e.g. with overlapping areas, is not "several").
    groups: last || analysis.present.some((group) => group.files.length === all.length) ? [] : groups,
    total: all.length,
    lastCount: lastFiles.length,
  };
  if (details.outside.length === 0 && details.groups.length <= 1 && partial.length === 0) return null;

  if (options.yes) {
    // Explicit non-interactive consent: still print the warning, never hide it.
    ui.showInconsistencies(details);
    return null;
  }
  for (;;) {
    const decision = await ui.reviewInconsistencies(details);
    if (decision === 'continue') return null;
    if (decision === 'cancel') throw new UserCancelledError(CANCELLED);
    if (decision === 'only-last') return new Set(lastFiles.map((file) => file.path.text));
    if (decision === 'choose') {
      const picked = await ui.selectCommitFiles({
        analysis,
        preselected: (lastFiles.length ? lastFiles : all).map((file) => file.path.text),
      });
      if (picked.length === 0) {
        logger.warn('No file selected.');
        continue;
      }
      return picked.length === all.length ? null : new Set(picked);
    }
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

  const scope = await chooseScope(context, analysis, options);

  const { message, signing } = await composeMessage(
    context,
    { analysis, scope, whitespaceOnly: () => stagedChangesAreWhitespaceOnly(repo) },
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
  const shared = await hasStagedChanges(repo);
  const sharedCount = shared
    ? (await repo.git.output(['diff', '--cached', '--name-only', '-z'], { trim: false })).split('\0').filter(Boolean).length
    : 0;
  const summary = areas.map((entry) => ({
    name: entry.name,
    count: entry.files.length,
    conflicts: entry.conflicts.length || (entry.error ? 1 : 0),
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

  let name = options.areas?.[0];
  let entry;
  for (;;) {
    const chosen = name ?? (await ui.selectComponent({ areas: summary, sharedCount }));
    if (chosen === 'cancel') throw new UserCancelledError('Commit cancelled. All staging areas are untouched.');
    entry = areas.find((candidate) => candidate.name === chosen);
    if (!entry) {
      throw new UsageError(`Unknown component "${chosen}".`, {
        hint: `Components: ${areas.map((candidate) => candidate.name).join(', ')}.`,
      });
    }
    if (entry.error) throw new WorkflowError(entry.error, { hint: `The "${entry.name}" staging area was left as it is. See "git-workflow staged".` });
    if (entry.conflicts.length) throw new StagingConflictError(entry.name, entry.conflicts);
    if (entry.files.length === 0) throw new WorkflowError(`Nothing is staged in the "${entry.name}" staging area.`);

    const numstat = await areaNumstat(repo, entry.name, head);
    const others = areas
      .filter((candidate) => candidate !== entry && candidate.files.length)
      .map((candidate) => `${candidate.name} (${candidate.files.length})`);
    if (options.yes) {
      ui.showComponentReview({ name: entry.name, files: entry.files, numstat, others });
      break;
    }
    const decision = await ui.reviewComponent({ name: entry.name, files: entry.files, numstat, others });
    if (decision === 'commit') break;
    if (decision === 'cancel') throw new UserCancelledError('Commit cancelled. All staging areas are untouched.');
    if (decision === 'diff') {
      logger.log((await areaDiff(repo, entry.name, head)).trimEnd());
      continue;
    }
    name = undefined; // back: choose another component
  }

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

  const result = await commitArea(repo, entry.name, message.paragraphs);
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
  if (result.sharedKept?.length) {
    logger.warn(`Git's shared index had its own staged version of ${result.sharedKept.length} committed path(s); it was kept: ${result.sharedKept.slice(0, 5).join(', ')}`);
  }
  logger.hint('Next: git commit (another component) or git push');
  return ExitCode.OK;
}
