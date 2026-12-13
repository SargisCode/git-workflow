import { classifyPushFailure } from '../git/remote.js';

const BY_NAME = {
  OperationCancelledError: 'cancelled',
  OperationTimeoutError: 'timeout',
  RepositoryBusyError: 'busy',
  StaleStateError: 'stale',
  UsageError: 'usage',
  ConfigError: 'config',
  GitNotFoundError: 'missing-dependency',
  MissingDependencyError: 'missing-dependency',
  UnsupportedGitError: 'unsupported',
  NotARepositoryError: 'not-a-repository',
  AuthError: 'locked',
};

const RETRYABLE = new Set(['busy', 'network', 'timeout', 'stale']);

const STDERR_PATTERNS = [
  ['busy', /index\.lock': File exists|Unable to create '.*\.lock'|another git process seems to be running/i],
  ['conflict', /\bCONFLICT\b|Merge conflict|could not apply|fix conflicts|unmerged files/i],
  ['dirty', /would be overwritten|uncommitted changes|unstaged changes|Please commit or stash|local changes/i],
];

export function classifyError(error) {
  const named = BY_NAME[error?.name];
  if (named) return { category: named, retryable: RETRYABLE.has(named) };
  if (error?.name !== 'GitError') {
    return { category: error?.name === 'WorkflowError' ? 'workflow' : 'internal', retryable: false };
  }
  const text = `${error.stderr ?? ''}\n${error.message ?? ''}`;
  for (const [category, pattern] of STDERR_PATTERNS) {
    if (pattern.test(text)) return { category, retryable: RETRYABLE.has(category) };
  }
  const remote = classifyPushFailure(text).kind;
  if (remote === 'auth' || remote === 'network') return { category: remote, retryable: RETRYABLE.has(remote) };
  return { category: 'git', retryable: false };
}
