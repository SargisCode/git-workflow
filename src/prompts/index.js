import { UsageError } from '../utils/errors.js';
import * as area from './area.prompt.js';
import * as commitType from './commit-type.prompt.js';
import * as commitMessage from './commit-message.prompt.js';
import * as pushPrompts from './push.prompt.js';
import * as initPrompts from './init.prompt.js';
import * as componentPrompts from './component.prompt.js';

/**
 * The user interface used by the commands. Commands never call @inquirer directly, which
 * keeps them testable with a scripted UI.
 *
 * @param {ReturnType<import('../utils/logger.js').createLogger>} logger
 */
export function createInteractiveUi(logger) {
  const withLogger =
    (fn) =>
    (options = {}) =>
      fn({ logger, ...options });
  return {
    showChangeSummary: withLogger(area.showChangeSummary),
    selectArea: withLogger(area.selectArea),
    selectAreas: withLogger(area.selectAreas),
    selectFiles: withLogger(area.selectFiles),
    selectHunkFiles: withLogger(area.selectHunkFiles),
    showStagingPreview: withLogger(area.showStagingPreview),
    choosePartialHandling: withLogger(area.choosePartialHandling),
    confirmStaging: withLogger(area.confirmStaging),
    showStagedAnalysis: withLogger(commitMessage.showStagedAnalysis),
    showInconsistencies: withLogger(commitMessage.showInconsistencies),
    reviewInconsistencies: withLogger(commitMessage.reviewInconsistencies),
    showStagedFiles: withLogger(commitMessage.showStagedFiles),
    selectScope: withLogger(commitMessage.selectScope),
    selectComponent: withLogger(componentPrompts.selectComponent),
    showComponentReview: withLogger(componentPrompts.showComponentReview),
    selectCommitType: withLogger(commitType.selectCommitType),
    inputDescription: withLogger(commitMessage.inputDescription),
    showCommitPreview: withLogger(commitMessage.showCommitPreview),
    confirmCommit: withLogger(commitMessage.confirmCommit),
    editDraft: withLogger(commitMessage.editDraft),
    showPushSummary: withLogger(pushPrompts.showPushSummary),
    confirmPush: withLogger(pushPrompts.confirmPush),
    confirmSetUpstream: withLogger(pushPrompts.confirmSetUpstream),
    selectRemote: withLogger(pushPrompts.selectRemote),
    selectPushComponent: withLogger(pushPrompts.selectPushComponent),
    showComponentPushPlan: withLogger(pushPrompts.showComponentPushPlan),
    confirmComponentPush: withLogger(pushPrompts.confirmComponentPush),
    showConfigProposal: withLogger(initPrompts.showConfigProposal),
    confirmWriteConfig: withLogger(initPrompts.confirmWriteConfig),
    confirmUnregister: withLogger(initPrompts.confirmUnregister),
    confirmMoveRegistration: withLogger(initPrompts.confirmMoveRegistration),
  };
}

/**
 * UI for non-interactive use (no TTY, or --yes): previews are printed, but any question
 * fails with the flag that answers it instead of hanging.
 */
export function createNonInteractiveUi(logger) {
  const ui = createInteractiveUi(logger);
  const missing = (what, flag) => () => {
    throw new UsageError(`Input required: ${what}, but no interactive terminal is available.`, {
      hint: `Run in a terminal, or pass ${flag}.`,
    });
  };
  return {
    ...ui,
    selectArea: missing('project area', '--area <name> or --path <path>'),
    selectAreas: missing('project areas', '--area <name> (repeatable)'),
    selectFiles: missing('files', '--path <path> (repeatable)'),
    selectHunkFiles: missing('files for hunk selection', 'a terminal (or use: git add -p <file>)'),
    choosePartialHandling: missing(
      'partial staging choice',
      '--yes (add --include-partial to stage them)',
    ),
    confirmStaging: missing('staging confirmation', '--yes'),
    reviewInconsistencies: missing('confirmation for partially staged files', '--yes'),
    selectComponent: missing('component to commit', '--area <component> (or --path <path>)'),

    selectScope: missing('commit scope', '--scope <scope> or --no-scope'),
    selectCommitType: missing('commit type', '--type <type>'),
    inputDescription: missing('commit description', '--message <description>'),
    confirmCommit: missing('commit confirmation', '--yes'),
    editDraft: missing('commit edit', '--yes'),
    confirmPush: missing('push confirmation', '--yes'),
    confirmSetUpstream: missing('upstream confirmation', '--yes --set-upstream'),
    selectRemote: missing('remote', '--remote <name>'),
    selectPushComponent: missing('component to push', '--area <component> (or --all for every commit)'),
    confirmComponentPush: missing('push confirmation', '--yes'),
    confirmWriteConfig: missing('confirmation to write the repository configuration', '--yes'),
    confirmUnregister: missing('confirmation to remove the registration', '--yes'),
    confirmMoveRegistration: missing('confirmation to move the registration', '--yes'),
  };
}
