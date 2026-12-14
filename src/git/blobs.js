import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

const REV = /^(HEAD|[0-9a-f]{40}([0-9a-f]{24})?|stash@\{\d{1,4}\})(\^[1-3])?$/;
const IMAGE_LIMIT = 5 * 1024 * 1024;
const IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};

export function imageType(file) {
  const ext = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase();
  return ext ? IMAGE_TYPES[ext] ?? null : null;
}

function requireBlobPath(file) {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
    throw new UsageError('File paths must be relative to the repository root.');
  }
  return file;
}

export class BlobService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async read({ rev, path: file } = {}) {
    requireBlobPath(file);
    const mime = imageType(file);
    if (rev === 'worktree') return this.#fromWorktree(file, mime);
    if (rev !== ':' && !(typeof rev === 'string' && REV.test(rev))) throw new UsageError('Choose a version of the file.');
    const spec = rev === ':' ? `:${file}` : `${rev}:${file}`;
    const sized = await this.#git.run(['cat-file', '-s', spec]);
    if (sized.code !== 0) return { exists: false, size: 0, mime, data: null };
    const size = Number(sized.stdout.trim());
    if (!mime || size > IMAGE_LIMIT) return { exists: true, size, mime, data: null };
    const content = await this.#git.run(['cat-file', 'blob', spec], { encoding: 'buffer' });
    return { exists: true, size, mime, data: content.code === 0 ? content.stdout.toString('base64') : null };
  }

  #fromWorktree(file, mime) {
    const full = path.join(this.#repo.root, ...file.split('/'));
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return { exists: false, size: 0, mime, data: null };
    }
    if (!stat.isFile()) return { exists: true, size: stat.size, mime: null, data: null };
    if (!mime || stat.size > IMAGE_LIMIT) return { exists: true, size: stat.size, mime, data: null };
    return { exists: true, size: stat.size, mime, data: readFileSync(full).toString('base64') };
  }
}
