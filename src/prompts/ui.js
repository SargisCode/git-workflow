import { UsageError } from '../utils/errors.js';
import * as area from './area.prompt.js';
import * as commitMessage from './commit-message.prompt.js';
import * as commitType from './commit-type.prompt.js';
import * as componentPrompts from './component.prompt.js';
import * as initPrompts from './init.prompt.js';
import * as pushPrompts from './push.prompt.js';

/**
 * The user interface used by the commands. Commands never call @inquirer directly, which
 * keeps them testable with a scripted UI (any object with these methods).
 */
export class InteractiveUi {
  #logger;

  /** @param {ReturnType<import('../utils/logger.js').createLogger>} logger */
  constructor(logger) {
    this.#logger = logger;
  }

  get logger() {
    return this.#logger;
  }

  showChangeSummary(options = {}) {
    return area.showChangeSummary({ logger: this.#logger, ...options });
  }

  selectArea(options = {}) {
    return area.selectArea({ logger: this.#logger, ...options });
  }

  selectAreas(options = {}) {
    return area.selectAreas({ logger: this.#logger, ...options });
  }

  selectFiles(options = {}) {
    return area.selectFiles({ logger: this.#logger, ...options });
  }

  selectHunkFiles(options = {}) {
    return area.selectHunkFiles({ logger: this.#logger, ...options });
  }

  showStagingPreview(options = {}) {
    return area.showStagingPreview({ logger: this.#logger, ...options });
  }

  choosePartialHandling(options = {}) {
    return area.choosePartialHandling({ logger: this.#logger, ...options });
  }

  confirmStaging(options = {}) {
    return area.confirmStaging({ logger: this.#logger, ...options });
  }

  showStagedAnalysis(options = {}) {
    return commitMessage.showStagedAnalysis({ logger: this.#logger, ...options });
  }

  showInconsistencies(options = {}) {
    return commitMessage.showInconsistencies({ logger: this.#logger, ...options });
  }

  reviewInconsistencies(options = {}) {
    return commitMessage.reviewInconsistencies({ logger: this.#logger, ...options });
  }

  showStagedFiles(options = {}) {
    return commitMessage.showStagedFiles({ logger: this.#logger, ...options });
  }

  selectScope(options = {}) {
    return commitMessage.selectScope({ logger: this.#logger, ...options });
  }

  selectComponent(options = {}) {
    return componentPrompts.selectComponent({ logger: this.#logger, ...options });
  }

  showComponentReview(options = {}) {
    return componentPrompts.showComponentReview({ logger: this.#logger, ...options });
  }

  selectCommitType(options = {}) {
    return commitType.selectCommitType({ logger: this.#logger, ...options });
  }

  inputDescription(options = {}) {
    return commitMessage.inputDescription({ logger: this.#logger, ...options });
  }

  showCommitPreview(options = {}) {
    return commitMessage.showCommitPreview({ logger: this.#logger, ...options });
  }

  confirmCommit(options = {}) {
    return commitMessage.confirmCommit({ logger: this.#logger, ...options });
  }

  editDraft(options = {}) {
    return commitMessage.editDraft({ logger: this.#logger, ...options });
  }

  showPushSummary(options = {}) {
    return pushPrompts.showPushSummary({ logger: this.#logger, ...options });
  }

  confirmPush(options = {}) {
    return pushPrompts.confirmPush({ logger: this.#logger, ...options });
  }

  confirmSetUpstream(options = {}) {
    return pushPrompts.confirmSetUpstream({ logger: this.#logger, ...options });
  }

  selectRemote(options = {}) {
    return pushPrompts.selectRemote({ logger: this.#logger, ...options });
  }

  selectPushComponent(options = {}) {
    return pushPrompts.selectPushComponent({ logger: this.#logger, ...options });
  }

  showComponentPushPlan(options = {}) {
    return pushPrompts.showComponentPushPlan({ logger: this.#logger, ...options });
  }

  confirmComponentPush(options = {}) {
    return pushPrompts.confirmComponentPush({ logger: this.#logger, ...options });
  }

  showConfigProposal(options = {}) {
    return initPrompts.showConfigProposal({ logger: this.#logger, ...options });
  }

  confirmWriteConfig(options = {}) {
    return initPrompts.confirmWriteConfig({ logger: this.#logger, ...options });
  }

  confirmUnregister(options = {}) {
    return initPrompts.confirmUnregister({ logger: this.#logger, ...options });
  }

  confirmMoveRegistration(options = {}) {
    return initPrompts.confirmMoveRegistration({ logger: this.#logger, ...options });
  }
}

/** A question that cannot be asked: fails with the flag that answers it. */
function refuse(what, flag) {
  throw new UsageError(`Input required: ${what}, but no interactive terminal is available.`, {
    hint: `Run in a terminal, or pass ${flag}.`,
  });
}

/**
 * UI for non-interactive use (no TTY, or --yes): previews are printed, but any question
 * fails with the flag that answers it instead of hanging.
 */
export class NonInteractiveUi extends InteractiveUi {
  selectArea() {
    return refuse('project area', '--area <name> or --path <path>');
  }

  selectAreas() {
    return refuse('project areas', '--area <name> (repeatable)');
  }

  selectFiles() {
    return refuse('files', '--path <path> (repeatable)');
  }

  selectHunkFiles() {
    return refuse('files for hunk selection', 'a terminal (or use: git add -p <file>)');
  }

  choosePartialHandling() {
    return refuse('partial staging choice', '--yes (add --include-partial to stage them)');
  }

  confirmStaging() {
    return refuse('staging confirmation', '--yes');
  }

  reviewInconsistencies() {
    return refuse('confirmation for partially staged files', '--yes');
  }

  selectComponent() {
    return refuse('component to commit', '--area <component> (or --path <path>)');
  }

  selectScope() {
    return refuse('commit scope', '--scope <scope> or --no-scope');
  }

  selectCommitType() {
    return refuse('commit type', '--type <type>');
  }

  inputDescription() {
    return refuse('commit description', '--message <description>');
  }

  confirmCommit() {
    return refuse('commit confirmation', '--yes');
  }

  editDraft() {
    return refuse('commit edit', '--yes');
  }

  confirmPush() {
    return refuse('push confirmation', '--yes');
  }

  confirmSetUpstream() {
    return refuse('upstream confirmation', '--yes --set-upstream');
  }

  selectRemote() {
    return refuse('remote', '--remote <name>');
  }

  selectPushComponent() {
    return refuse('component to push', '--area <component> (or --all for every commit)');
  }

  confirmComponentPush() {
    return refuse('push confirmation', '--yes');
  }

  confirmWriteConfig() {
    return refuse('confirmation to write the repository configuration', '--yes');
  }

  confirmUnregister() {
    return refuse('confirmation to remove the registration', '--yes');
  }

  confirmMoveRegistration() {
    return refuse('confirmation to move the registration', '--yes');
  }
}
