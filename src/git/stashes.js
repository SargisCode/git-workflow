import { GitError, UsageError } from '../utils/errors.js';

const FIELD = '\x1f';
const STASH_REF = /^stash@\{\d+\}$/;
const DIFF_LIMIT = 512 * 1024;

function requireRef(ref) {
  if (typeof ref !== 'string' || !STASH_REF.test(ref)) throw new UsageError('Choose a stash entry.');
  return ref;
}

export class StashService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async list() {
    const result = await this.#git.run(['stash', 'list', `--format=%gd${FIELD}%h${FIELD}%ct${FIELD}%gs`]);
    if (result.code !== 0) return [];
    return result.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [ref, short, date, subject] = line.split(FIELD);
        const branch = /^(?:WIP on|On) ([^:]+):/.exec(subject)?.[1] ?? null;
        return { ref, short, date: Number(date), subject, branch };
      });
  }

  async save({ message = '', includeUntracked = false } = {}) {
    if (typeof message !== 'string') throw new UsageError('The stash message must be text.');
    const args = ['stash', 'push'];
    if (includeUntracked) args.push('--include-untracked');
    if (message.trim()) args.push('-m', message.trim());
    const result = await this.#run(args, 'Could not stash the changes');
    if (/No local changes to save/.test(result.stdout + result.stderr)) {
      throw new UsageError('There are no local changes to stash.');
    }
    return result;
  }

  async apply(ref, { index = false } = {}) {
    return this.#run(['stash', 'apply', ...(index ? ['--index'] : []), requireRef(ref)], `Could not apply ${ref}`);
  }

  async pop(ref, { index = false } = {}) {
    return this.#run(['stash', 'pop', ...(index ? ['--index'] : []), requireRef(ref)], `Could not pop ${ref}`);
  }

  async drop(ref) {
    return this.#run(['stash', 'drop', requireRef(ref)], `Could not drop ${ref}`);
  }

  async diff(ref, { ignoreWhitespace = false } = {}) {
    requireRef(ref);
    const space = ignoreWhitespace ? ['-w'] : [];
    const withUntracked = await this.#git.run(['stash', 'show', '-p', '-M', ...space, '--include-untracked', ref]);
    const text = withUntracked.code === 0 ? withUntracked.stdout : await this.#git.output(['stash', 'show', '-p', '-M', ...space, ref], { trim: false });
    return text.length > DIFF_LIMIT ? { text: text.slice(0, DIFF_LIMIT), truncated: true } : { text, truncated: false };
  }

  async #run(args, failure) {
    const result = await this.#git.run(args);
    if (result.code !== 0) {
      const conflict = /conflict/i.test(result.stdout + result.stderr);
      throw new GitError(`${failure}: ${(result.stderr || result.stdout).trim().split('\n').slice(-3).join('\n') || `exit code ${result.code}`}`, {
        args,
        code: result.code,
        stderr: result.stderr,
        hint: conflict ? 'Resolve the conflicts in the files, stage them, and drop the stash when you no longer need it (a failed pop keeps the stash).' : undefined,
      });
    }
    return { stdout: result.stdout, stderr: result.stderr };
  }
}
