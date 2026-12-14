export class ApiError extends Error {
  constructor({ message, hint = null, problems = [], category = null }) {
    super(message);
    this.hint = hint;
    this.problems = problems;
    this.category = category;
  }
}

const GUARDED = new Set(['deleteBranch', 'stashDrop', 'abortOperation', 'reset', 'reflogReset', 'undoLastCommit', 'discard', 'forcePush', 'deleteRemoteBranch', 'deleteTag', 'deleteRemoteTag', 'removeRemote']);

let expectation = () => null;

export function expectRepositoryState(provider) {
  expectation = provider;
}

export async function call(method, args) {
  const expect = GUARDED.has(method) && !(args && 'expect' in args) ? expectation() : null;
  const response = await window.gitWorkflow.invoke(method, expect ? { ...(args ?? {}), expect } : args);
  if (!response.ok) throw new ApiError(response.error);
  return response.value;
}
