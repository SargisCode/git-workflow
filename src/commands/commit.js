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
import { filesOutsideArea, resolveScope } from '../workflow/scope-resolver.js';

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
 * Warn about staged content the user may not expect: files outside the area chosen in
 * the latest "git add .", and files with further unstaged changes. Nothing is changed;
 * the user reviews, continues or cancels.
 */
async function confirmConsistency({ repo, config, ui, logger }, analysis, options) {
  const branch = await getCurrentBranch(repo);
  const head = await getHeadCommit(repo);
  const verdict = validateState(loadState(repo), { repositoryId: repo.id, branch, head, config });
  if (!verdict.valid && verdict.reason !== 'missing') {
    logger.info(`Previous "git add ." selection not used: ${verdict.message}`);
  }
  const selectedArea = verdict.valid && verdict.area ? verdict.area.name : null;
  const outside = selectedArea
    ? filesOutsideArea(analysis, selectedArea).map((f) => f.path.text)
    : [];

  const statusEntries = await getStatus(repo);
  const partial = statusEntries.filter(isPartiallyStaged).map((entry) => entry.path.text);

  if (outside.length === 0 && partial.length === 0) return;

  if (options.yes) {
    // Explicit non-interactive consent: still print the warning, never hide it.
    ui.showInconsistencies({ selectedArea, outside, partial });
    return;
  }
  for (;;) {
    const decision = await ui.reviewInconsistencies({ selectedArea, outside, partial });
    if (decision === 'continue') return;
    if (decision === 'cancel') throw new UserCancelledError(CANCELLED);
    ui.showStagedFiles({ files: analysis.files, numstat: await getStagedNumstat(repo), partial });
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

  await checkPreconditions(context);
  const fingerprint = await getIndexFingerprint(repo);

  const analysis = await analyzeStaged(repo, config.areas);
  ui.showStagedAnalysis({ analysis });
  await confirmConsistency(context, analysis, options);

  const scope = await chooseScope(context, analysis, options);

  const allowCustom = config.commit.allowCustomType;
  let type = options.type;
  if (type === undefined) {
    const suggestion = config.commit.suggestType
      ? suggestCommitType({
          files: analysis.files,
          branch: await getCurrentBranch(repo),
          whitespaceOnly: await stagedChangesAreWhitespaceOnly(repo),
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

  if ((await getIndexFingerprint(repo)) !== fingerprint) {
    throw new WorkflowError(
      'The staged changes were modified while the commit was being prepared (another Git process or editor changed the index). Nothing was committed.',
      { hint: 'Review them with "git diff --staged" and run "git commit" again.' },
    );
  }

  const result = await createCommit(repo, message.paragraphs);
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
  logger.hint('Next: git push');
  return ExitCode.OK;
}
