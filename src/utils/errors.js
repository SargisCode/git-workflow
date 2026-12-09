/**
 * Error types and process exit codes.
 *
 * Every error the CLI expects to happen carries a user-facing message, an optional
 * actionable hint and the exit code the process should finish with.
 */

export const ExitCode = Object.freeze({
  OK: 0,
  /** Generic failure, including a failed Git command. */
  ERROR: 1,
  /** Invalid usage or invalid configuration. */
  USAGE: 2,
  /** The user declined or cancelled; nothing was changed. */
  ABORTED: 3,
  /** Same code Git uses when it is run outside a repository. */
  NOT_A_REPOSITORY: 128,
  /** Interrupted with Ctrl+C (128 + SIGINT). */
  INTERRUPTED: 130,
});

export class WorkflowError extends Error {
  /**
   * @param {string} message What went wrong.
   * @param {{ hint?: string, exitCode?: number, cause?: unknown }} [options]
   */
  constructor(message, { hint, exitCode = ExitCode.ERROR, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'WorkflowError';
    this.hint = hint;
    this.exitCode = exitCode;
  }
}

export class ConfigError extends WorkflowError {
  /**
   * @param {string} message
   * @param {{ problems?: string[], hint?: string, cause?: unknown }} [options]
   */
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
  /**
   * @param {string} message
   * @param {{ args?: string[], code?: number | null, stderr?: string, hint?: string }} [details]
   */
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

/**
 * True when an @inquirer prompt was closed with Ctrl+C / Ctrl+D or aborted.
 * @param {unknown} error
 */
export function isPromptExit(error) {
  return (
    error instanceof Error &&
    (error.name === 'ExitPromptError' ||
      error.name === 'AbortPromptError' ||
      error.name === 'CancelPromptError')
  );
}
