import { runAdd } from '../commands/add.js';
import { runCommit } from '../commands/commit.js';
import { runConfig } from '../commands/config.js';
import { runDoctor } from '../commands/doctor.js';
import { runInit } from '../commands/init.js';
import { runPush } from '../commands/push.js';
import { runRepo } from '../commands/repo.js';
import { runStage, runStaged, runUnstage } from '../commands/staging.js';
import { runStatus } from '../commands/status.js';

/** Commands that need a repository and a valid configuration (file or detected). */
export const ROUTES = Object.freeze({
  add: runAdd,
  commit: runCommit,
  push: runPush,
  status: runStatus,
  config: runConfig,
  stage: runStage,
  unstage: runUnstage,
  staged: runStaged,
});

/** Commands that need a repository but must work without a configuration. */
export const SETUP_ROUTES = Object.freeze({ init: runInit });

/** Commands that manage registrations; they take an optional repository path. */
export const MANAGEMENT_ROUTES = Object.freeze({ repo: runRepo });

/** Commands that work anywhere. */
export const STANDALONE_ROUTES = Object.freeze({ doctor: runDoctor });

/** Commands that change the repository; refused when re-entered from our own Git child. */
export const WORKFLOW_COMMANDS = Object.freeze(['add', 'commit', 'push']);
