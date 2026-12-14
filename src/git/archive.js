import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

export const ARCHIVE_FORMATS = Object.freeze({
  zip: { extension: '.zip', label: 'ZIP' },
  'tar.gz': { extension: '.tar.gz', label: 'tar.gz' },
  tar: { extension: '.tar', label: 'tar' },
});

export class ArchiveService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #resolve(ref) {
    if (typeof ref !== 'string' || !ref.trim() || ref.startsWith('-') || /[\0-\x1f\x7f]/.test(ref)) throw new UsageError('Choose a branch, tag or commit.');
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref.trim()}^{commit}`]);
    if (result.code !== 0) throw new UsageError(`“${ref.trim()}” is not a branch, tag or commit in this repository.`);
    return result.stdout.trim();
  }

  async suggestName(ref) {
    const sha = await this.#resolve(ref);
    const project = path.basename(this.#repo.root);
    const label = String(ref).trim().replace(/^refs\/(heads|tags)\//, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || sha.slice(0, 7);
    return `${project}-${label === 'HEAD' ? sha.slice(0, 7) : label}`;
  }

  async create({ ref, format = 'zip', destination, prefix = null } = {}) {
    const kind = ARCHIVE_FORMATS[format];
    if (!kind) throw new UsageError('Choose ZIP, tar.gz or tar.');
    if (typeof destination !== 'string' || !path.isAbsolute(destination) || destination.includes('\0')) throw new UsageError('Choose where to save the archive.');
    if (!destination.toLowerCase().endsWith(kind.extension)) throw new UsageError(`The file name must end in ${kind.extension}.`);
    const folder = path.dirname(destination);
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UsageError('That folder does not exist.');
    const root = path.resolve(this.#repo.root);
    const inside = path.relative(root, path.resolve(destination));
    if (!inside.startsWith('..') && !path.isAbsolute(inside)) throw new UsageError('Save the archive outside the repository, so it does not end up in your changes.');
    const sha = await this.#resolve(ref);
    const top = prefix === null ? null : String(prefix).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (top !== null && (top.split('/').includes('..') || /[\0-\x1f]/.test(top))) throw new UsageError('Choose a simpler folder name for inside the archive.');
    await this.#git.output(['archive', `--format=${format}`, ...(top ? [`--prefix=${top}/`] : []), '-o', destination, sha]);
    return { sha, destination, format, bytes: statSync(destination).size };
  }
}
