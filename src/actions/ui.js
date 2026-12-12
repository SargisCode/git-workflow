import { UsageError } from '../utils/errors.js';

function refuse(what, option) {
  throw new UsageError(`Missing input: ${what}.`, { hint: `Pass ${option}.` });
}

export class NonInteractiveUi {
  #logger;

  constructor(logger) {
    this.#logger = logger;
  }

  get logger() {
    return this.#logger;
  }

  showChangeSummary() {}

  showStagingPreview() {}

  showStagedAnalysis() {}

  showInconsistencies() {}

  showStagedFiles() {}

  showComponentReview() {}

  showCommitPreview() {}

  showPushSummary() {}

  showComponentPushPlan() {}

  showConfigProposal() {}

  selectArea() {
    return refuse('project area', 'the "areas" or "paths" option');
  }

  selectAreas() {
    return refuse('project areas', 'the "areas" option');
  }

  selectFiles() {
    return refuse('files', 'the "paths" option');
  }

  selectHunkFiles() {
    return refuse('files for hunk selection', 'the "paths" option');
  }

  choosePartialHandling() {
    return refuse('partial staging choice', '"yes" (and "includePartial" to stage them)');
  }

  confirmStaging() {
    return refuse('staging confirmation', '"yes"');
  }

  reviewInconsistencies() {
    return refuse('confirmation for partially staged files', '"yes"');
  }

  selectComponent() {
    return refuse('component to commit', 'the "areas" or "paths" option');
  }

  selectScope() {
    return refuse('commit scope', '"scope" or "noScope"');
  }

  selectCommitType() {
    return refuse('commit type', '"type"');
  }

  inputDescription() {
    return refuse('commit description', '"message"');
  }

  confirmCommit() {
    return refuse('commit confirmation', '"yes"');
  }

  editDraft() {
    return refuse('commit edit', '"yes"');
  }

  confirmPush() {
    return refuse('push confirmation', '"yes"');
  }

  confirmSetUpstream() {
    return refuse('upstream confirmation', '"yes" and "setUpstream"');
  }

  selectRemote() {
    return refuse('remote', '"remote"');
  }

  selectPushComponent() {
    return refuse('component to push', 'the "areas" option (or "all")');
  }

  confirmComponentPush() {
    return refuse('push confirmation', '"yes"');
  }

  confirmWriteConfig() {
    return refuse('confirmation to write the repository configuration', '"yes"');
  }

  confirmUnregister() {
    return refuse('confirmation to remove the registration', '"yes"');
  }

  confirmMoveRegistration() {
    return refuse('confirmation to move the registration', '"yes"');
  }
}
