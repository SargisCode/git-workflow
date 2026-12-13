import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { GitClient } from '../git/git-client.js';
import { GitError, UsageError, WorkflowError } from '../utils/errors.js';

export async function initRepository({ dir, env = process.env, branch = 'main' }) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new UsageError('Choose a folder for the new repository.');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`There is no folder at ${dir}.`);
  const git = new GitClient({ cwd: dir, env });
  const inside = await git.run(['rev-parse', '--show-toplevel']);
  if (inside.code === 0) {
    const top = inside.stdout.trim();
    if (path.resolve(top) === path.resolve(dir)) throw new WorkflowError('This folder is already a Git repository.', { hint: 'Open it instead.' });
    throw new WorkflowError(`This folder is inside the repository at ${top}.`, { hint: 'Choose a folder outside it, or open that repository instead.' });
  }
  const check = await git.run(['check-ref-format', '--branch', branch]);
  if (check.code !== 0) throw new UsageError(`"${branch}" is not a valid branch name.`);
  const result = await git.run(['init', '--quiet', `--initial-branch=${branch}`]);
  if (result.code !== 0) throw new GitError(`Could not create the repository: ${result.stderr.trim()}`, { args: ['init'], code: result.code, stderr: result.stderr });
  return dir;
}
