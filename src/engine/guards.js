import { statSync } from 'node:fs';
import path from 'node:path';
import { RepositoryBusyError, StaleStateError, UsageError } from '../utils/errors.js';

const STALE_LOCK_MS = 10 * 60 * 1000;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

export function lockFiles(repo) {
  const candidates = [path.join(repo.gitDir, 'index.lock'), path.join(repo.commonDir, 'HEAD.lock'), path.join(repo.gitDir, 'HEAD.lock')];
  return [...new Set(candidates)];
}

export function assertNoExternalGit(repo, { now = Date.now } = {}) {
  for (const file of lockFiles(repo)) {
    let stats;
    try {
      stats = statSync(file);
    } catch {
      continue;
    }
    const age = now() - stats.mtimeMs;
    const relative = path.relative(repo.root, file) || file;
    throw new RepositoryBusyError(`Another Git process is using this repository (${relative} exists).`, {
      hint: age > STALE_LOCK_MS
        ? `The lock is ${Math.round(age / 60000)} minutes old, so a Git process may have crashed. If no Git program (terminal, editor, other app) is running, delete ${file} and try again.`
        : 'Wait for the other Git program (terminal, editor or IDE) to finish, then try again.',
    });
  }
}

export function normalizeExpectation(expect) {
  if (expect === undefined || expect === null) return null;
  if (typeof expect !== 'object') throw new UsageError('"expect" must describe the repository state the action was prepared for.');
  const result = {};
  if (expect.head !== undefined) {
    if (expect.head !== null && (typeof expect.head !== 'string' || !SHA.test(expect.head))) throw new UsageError('"expect.head" must be a full commit ID or null.');
    result.head = expect.head;
  }
  if (expect.branch !== undefined) {
    if (expect.branch !== null && typeof expect.branch !== 'string') throw new UsageError('"expect.branch" must be a branch name or null.');
    result.branch = expect.branch;
  }
  return Object.keys(result).length ? result : null;
}

export async function assertExpectedState(repo, expect) {
  const expectation = normalizeExpectation(expect);
  if (!expectation) return;
  if (expectation.head !== undefined) {
    const head = await repo.headCommit();
    if (head !== expectation.head) {
      throw new StaleStateError('The repository changed since this was shown: HEAD now points to a different commit.', {
        hint: 'Something else (a terminal, editor or another window) changed the repository. Look at the refreshed state, then try again.',
      });
    }
  }
  if (expectation.branch !== undefined) {
    const branch = await repo.currentBranch();
    if (branch !== expectation.branch) {
      throw new StaleStateError(`The repository changed since this was shown: the current branch is now ${branch ? `"${branch}"` : 'detached'}.`, {
        hint: 'Look at the refreshed state, then try again.',
      });
    }
  }
}
