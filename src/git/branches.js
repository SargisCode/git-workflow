import { GitError, UsageError, WorkflowError } from '../utils/errors.js';

const FIELD = '\x1f';
const RECORD = '\x1e';
const FORMAT = [
  '%(refname)',
  '%(refname:short)',
  '%(objectname:short)',
  '%(upstream:short)',
  '%(upstream:track,nobracket)',
  '%(HEAD)',
  '%(committerdate:unix)',
  '%(contents:subject)',
].join(FIELD);

function parseTrack(text) {
  if (text === 'gone') return { ahead: 0, behind: 0, gone: true };
  const ahead = /ahead (\d+)/.exec(text);
  const behind = /behind (\d+)/.exec(text);
  return { ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0, gone: false };
}

export class BranchService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async list() {
    const out = await this.#git.output(['for-each-ref', `--format=${FORMAT}${RECORD}`, 'refs/heads', 'refs/remotes'], { trim: false });
    const local = [];
    const remote = [];
    for (const record of out.split(RECORD)) {
      const line = record.replace(/^\n/, '');
      if (!line) continue;
      const [ref, name, sha, upstream, track, head, date, subject] = line.split(FIELD);
      const common = { name, sha, date: Number(date) || 0, subject };
      if (ref.startsWith('refs/heads/')) {
        local.push({ ...common, current: head === '*', upstream: upstream || null, ...parseTrack(track) });
      } else if (!ref.endsWith('/HEAD')) {
        const [remoteName] = ref.slice('refs/remotes/'.length).split('/');
        remote.push({ ...common, remote: remoteName });
      }
    }
    return { local, remote };
  }

  async validateName(name) {
    if (typeof name !== 'string' || name.trim() === '') throw new UsageError('Enter a branch name.');
    if (name.startsWith('-')) throw new UsageError(`"${name}" is not a valid branch name.`);
    const result = await this.#git.run(['check-ref-format', '--branch', name]);
    if (result.code !== 0) throw new UsageError(`"${name}" is not a valid branch name.`);
    return name;
  }

  async create(name, { from = null, checkout = true, track = false } = {}) {
    await this.validateName(name);
    if (await this.#exists(name)) throw new WorkflowError(`A branch "${name}" already exists.`, { hint: 'Choose another name, or switch to the existing branch.' });
    if (from !== null) await this.#requireCommit(from);
    const remoteBranch = from !== null && (await this.#git.run(['show-ref', '--verify', '--quiet', `refs/remotes/${from}`])).code === 0;
    const args = checkout ? ['switch', '-c', name] : ['branch'];
    if (remoteBranch) args.push(track ? '--track' : '--no-track');
    if (!checkout) args.push(name);
    if (from !== null) args.push(from);
    return this.#run(args, `Could not create branch "${name}"`, (stderr) =>
      /would be overwritten/.test(stderr) ? 'Your uncommitted changes clash with that branch. Commit or stash them first, or create the branch without switching.' : undefined,
    );
  }

  async switch(name) {
    if (typeof name !== 'string' || !name || name.startsWith('-')) throw new UsageError('Choose a branch to switch to.');
    const { local, remote } = await this.list();
    if (local.some((branch) => branch.name === name)) return this.#run(['switch', name], `Could not switch to "${name}"`);
    const tracked = remote.find((branch) => branch.name === name);
    if (!tracked) throw new UsageError(`There is no branch "${name}".`);
    const localName = name.slice(tracked.remote.length + 1);
    if (local.some((branch) => branch.name === localName)) {
      throw new WorkflowError(`A local branch "${localName}" already exists.`, { hint: `Switch to "${localName}" instead.` });
    }
    return this.#run(['switch', '--track', '-c', localName, name], `Could not check out "${name}"`);
  }

  async rename(from, to) {
    await this.validateName(to);
    if (!(await this.#exists(from))) throw new UsageError(`There is no branch "${from}".`);
    return this.#run(['branch', '-m', '--', from, to], `Could not rename "${from}"`);
  }

  async delete(name, { force = false } = {}) {
    if (!(await this.#exists(name))) throw new UsageError(`There is no branch "${name}".`);
    if ((await this.#repo.currentBranch()) === name) {
      throw new WorkflowError(`"${name}" is the current branch and cannot be deleted.`, { hint: 'Switch to another branch first.' });
    }
    return this.#run(['branch', force ? '-D' : '-d', '--', name], `Could not delete "${name}"`, (stderr) =>
      /not fully merged/.test(stderr) ? 'It has commits that are on no other branch. Delete it anyway only if you no longer need them.' : undefined,
    );
  }

  async #exists(name) {
    if (typeof name !== 'string' || !name) return false;
    const result = await this.#git.run(['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
    return result.code === 0;
  }

  async #requireCommit(ref) {
    if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new UsageError('Choose where the branch starts.');
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (result.code !== 0) throw new UsageError(`"${ref}" is not a commit or branch.`);
  }

  async #run(args, failure, hintFor = () => undefined) {
    const result = await this.#git.run(args);
    if (result.code !== 0) {
      const detail = result.stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n');
      throw new GitError(`${failure}: ${detail || `exit code ${result.code}`}`, {
        args,
        code: result.code,
        stderr: result.stderr,
        hint: hintFor(result.stderr),
      });
    }
    return { stdout: result.stdout, stderr: result.stderr };
  }
}
