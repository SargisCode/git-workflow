export const ExitCode = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  ABORTED: 3,
  NOT_A_REPOSITORY: 128,
  INTERRUPTED: 130,
});

export class WorkflowError extends Error {
  constructor(message, { hint, exitCode = ExitCode.ERROR, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'WorkflowError';
    this.hint = hint;
    this.exitCode = exitCode;
  }
}

export class ConfigError extends WorkflowError {
  constructor(message, { problems = [], hint, cause } = {}) {
    super(message, { hint, exitCode: ExitCode.USAGE, cause });
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export class UsageError extends WorkflowError {
  constructor(message, { hint } = {}) {
    super(message, { hint, exitCode: ExitCode.USAGE });
    this.name = 'UsageError';
  }
}

export class GitError extends WorkflowError {
  constructor(message, { args = [], code = null, stderr = '', hint } = {}) {
    super(message, { hint, exitCode: ExitCode.ERROR });
    this.name = 'GitError';
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

export class GitNotFoundError extends WorkflowError {
  constructor(binary = 'git') {
    super(`Git executable "${binary}" was not found.`, {
      hint: 'Install Git (macOS: "xcode-select --install" or "brew install git"; Debian/Ubuntu: "sudo apt install git") and make sure it is on your PATH.',
      exitCode: ExitCode.ERROR,
    });
    this.name = 'GitNotFoundError';
  }
}

export class NotARepositoryError extends WorkflowError {
  constructor(cwd) {
    super(`Not a Git repository: ${cwd}`, {
      hint: 'Run the command inside a Git working tree, or create one with "git init".',
      exitCode: ExitCode.NOT_A_REPOSITORY,
    });
    this.name = 'NotARepositoryError';
  }
}

export class UserCancelledError extends WorkflowError {
  constructor(message = 'Cancelled. Nothing was changed.') {
    super(message, { exitCode: ExitCode.ABORTED });
    this.name = 'UserCancelledError';
  }
}

export function isPromptExit(error) {
  return (
    error instanceof Error &&
    (error.name === 'ExitPromptError' ||
      error.name === 'AbortPromptError' ||
      error.name === 'CancelPromptError')
  );
}

export class OperationCancelledError extends WorkflowError {
  constructor(message = 'The operation was cancelled.', { hint } = {}) {
    super(message, { hint, exitCode: ExitCode.INTERRUPTED });
    this.name = 'OperationCancelledError';
  }
}

export class OperationTimeoutError extends WorkflowError {
  constructor(seconds, { hint } = {}) {
    super(`The operation did not finish within ${seconds} seconds and was stopped.`, { hint, exitCode: ExitCode.INTERRUPTED });
    this.name = 'OperationTimeoutError';
  }
}

export class RepositoryBusyError extends WorkflowError {
  constructor(message, { hint } = {}) {
    super(message, { hint, exitCode: ExitCode.ERROR });
    this.name = 'RepositoryBusyError';
  }
}

export class StaleStateError extends WorkflowError {
  constructor(message, { hint } = {}) {
    super(message, { hint, exitCode: ExitCode.ERROR });
    this.name = 'StaleStateError';
  }
}

export class MissingDependencyError extends WorkflowError {
  constructor(tool, { hint } = {}) {
    super(`${tool} is not installed or not on your PATH.`, { hint, exitCode: ExitCode.ERROR });
    this.name = 'MissingDependencyError';
    this.tool = tool;
  }
}

export class UnsupportedGitError extends WorkflowError {
  constructor(feature, required, { hint } = {}) {
    super(`${feature} needs Git ${required} or newer.`, { hint: hint ?? 'Upgrade Git and restart git-workflow.', exitCode: ExitCode.ERROR });
    this.name = 'UnsupportedGitError';
    this.feature = feature;
    this.required = required;
  }
}
