import { GitError, UsageError, WorkflowError } from '../utils/errors.js';

const FIELD = '\x1f';
const FORMAT = ['%(refname:short)', '%(objecttype)', '%(objectname:short)', '%(*objectname:short)', '%(creatordate:unix)', '%(contents:subject)', '%(*subject)', '%(taggername)'].join(FIELD);

export class TagService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async list() {
    const result = await this.#git.run(['for-each-ref', '--sort=-creatordate', `--format=${FORMAT}`, 'refs/tags']);
    if (result.code !== 0) return [];
    return result.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, type, object, peeled, date, subject, commitSubject, tagger] = line.split(FIELD);
        const annotated = type === 'tag';
        return {
          name,
          annotated,
          sha: annotated ? peeled || object : object,
          date: Number(date) || 0,
          message: annotated ? subject : '',
          subject: annotated ? commitSubject : subject,
          tagger: annotated ? tagger : null,
        };
      });
  }

  async validateName(name) {
    if (typeof name !== 'string' || !name.trim() || name.startsWith('-')) throw new UsageError('Enter a tag name.');
    const result = await this.#git.run(['check-ref-format', `refs/tags/${name}`]);
    if (result.code !== 0) throw new UsageError(`"${name}" is not a valid tag name.`);
    return name;
  }

  async create({ name, target = 'HEAD', message = '', keepHashLines = false }) {
    await this.validateName(name);
    if (await this.#exists(name)) throw new WorkflowError(`A tag "${name}" already exists.`, { hint: 'Choose another name, or delete the old tag first.' });
    if (typeof target !== 'string' || !target || target.startsWith('-')) throw new UsageError('Choose the commit to tag.');
    const commit = await this.#git.run(['rev-parse', '--verify', '--quiet', `${target}^{commit}`]);
    if (commit.code !== 0) throw new UsageError(`"${target}" is not a commit.`);
    const text = typeof message === 'string' ? message.trim() : '';
    const args = text ? ['tag', '-a', ...(keepHashLines ? ['--cleanup=whitespace'] : []), name, '-F', '-', target] : ['tag', name, target];
    return this.#run(args, `Could not create tag "${name}"`, text ? `${text}\n` : undefined);
  }

  async delete(name) {
    if (!(await this.#exists(name))) throw new UsageError(`There is no tag "${name}".`);
    return this.#run(['tag', '-d', name], `Could not delete tag "${name}"`);
  }

  async push({ name = null, remote }) {
    await this.#requireRemote(remote);
    if (name !== null && !(await this.#exists(name))) throw new UsageError(`There is no tag "${name}".`);
    return this.#run(['push', remote, name === null ? '--tags' : `refs/tags/${name}`], name === null ? 'Could not push the tags' : `Could not push tag "${name}"`);
  }

  async deleteRemote({ name, remote }) {
    await this.#requireRemote(remote);
    await this.validateName(name);
    return this.#run(['push', remote, '--delete', `refs/tags/${name}`], `Could not delete tag "${name}" on ${remote}`);
  }

  async #requireRemote(remote) {
    if (!(await this.#repo.remotes.list()).includes(remote)) throw new UsageError(`Unknown remote "${remote}".`);
  }

  async #exists(name) {
    if (typeof name !== 'string' || !name) return false;
    return (await this.#git.run(['show-ref', '--verify', '--quiet', `refs/tags/${name}`])).code === 0;
  }

  async #run(args, failure, input) {
    const result = await this.#git.run(args, input === undefined ? {} : { input });
    if (result.code !== 0) {
      const detail = result.stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n');
      throw new GitError(`${failure}: ${detail || `exit code ${result.code}`}`, { args, code: result.code, stderr: result.stderr });
    }
    return { stdout: result.stdout, stderr: result.stderr };
  }
}
