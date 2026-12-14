import { UsageError } from '../utils/errors.js';

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const MAX = 64 * 1024;

function requireCommit(sha) {
  if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new UsageError('Choose a commit.');
  return sha;
}

export class NotesService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async get(sha) {
    requireCommit(sha);
    const result = await this.#git.run(['notes', 'show', sha]);
    if (result.code !== 0) return { sha, note: null };
    return { sha, note: result.stdout.replace(/\n+$/, '') };
  }

  async set(sha, text) {
    requireCommit(sha);
    if (typeof text !== 'string' || !text.trim()) throw new UsageError('Write a note, or remove it instead.');
    if (text.includes('\0') || text.length > MAX) throw new UsageError('The note is too long.');
    await this.#git.output(['cat-file', '-e', `${sha}^{commit}`]);
    await this.#git.output(['notes', 'add', '-f', '-F', '-', sha], { input: `${text.replace(/\s+$/, '')}\n` });
    return this.get(sha);
  }

  async remove(sha) {
    requireCommit(sha);
    const result = await this.#git.run(['notes', 'remove', '--ignore-missing', sha]);
    if (result.code !== 0) throw new UsageError(`Could not remove the note: ${result.stderr.trim().split('\n').pop()}`);
    return { sha, note: null };
  }
}
