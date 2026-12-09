import { describe, expect, it } from 'vitest';
import { classifyPushFailure, redactUrl } from '../../src/git/remote.js';

describe('push failure classification', () => {
  it.each([
    ['remote: Invalid username or password.\nfatal: Authentication failed for ...', 'auth'],
    [
      'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
      'auth',
    ],
    [
      'remote: Permission to org/repo.git denied to user.\nfatal: unable to access ...: The requested URL returned error: 403',
      'auth',
    ],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'auth'],
    ['ERROR: Repository not found.\nfatal: Could not read from remote repository.', 'auth'],
    [
      "fatal: unable to access 'https://github.com/x/': Could not resolve host: github.com",
      'network',
    ],
    [
      'ssh: connect to host github.com port 22: Operation timed out\nfatal: Could not read from remote repository.',
      'network',
    ],
    ['fatal: the remote end hung up unexpectedly', 'network'],
    [' ! [rejected]        main -> main (fetch first)', 'rejected'],
    [
      'error: failed to push some refs\nhint: Updates were rejected because the tip of your current branch is behind',
      'rejected',
    ],
    ['remote: error: GH006: Protected branch update failed for refs/heads/main.', 'protected'],
    ["error: failed to push some refs to 'x'\nerror: pre-push hook declined", 'hook'],
    ['something else entirely', 'unknown'],
  ])('classifies %j as %s', (stderr, kind) => {
    expect(classifyPushFailure(stderr).kind).toBe(kind);
  });

  it('never prints credentials embedded in remote URLs', () => {
    expect(redactUrl('https://user:secret-token@github.com/org/repo.git')).toBe(
      'https://github.com/org/repo.git',
    );
    expect(redactUrl('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git');
  });
});
