import { cpSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { GitClient } from './git-client.js';
import { UsageError } from '../utils/errors.js';

export const BACKUP_KINDS = Object.freeze(['full', 'bare']);

function stamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function requireFolder(folder, what) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0')) throw new UsageError(`Choose ${what}.`);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UsageError(`${folder} is not a folder.`);
  return path.resolve(folder);
}

function inside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function refsOf(git) {
  const out = await git.output(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'], { trim: false });
  return out.split('\n').filter(Boolean).sort();
}

export async function verifyBackup(git, expected = null) {
  const fsck = await git.run(['fsck', '--no-progress', '--no-dangling']);
  const problems = `${fsck.stderr}\n${fsck.stdout}`.split('\n').map((line) => line.trim()).filter((line) => line && !/^(notice|Checking)/i.test(line));
  const refs = await refsOf(git);
  const missing = expected ? expected.filter((ref) => !refs.includes(ref)) : [];
  return { ok: fsck.code === 0 && problems.length === 0 && missing.length === 0, problems: problems.slice(0, 50), refs: refs.length, missingRefs: missing.slice(0, 50) };
}

export class BackupService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #layout() {
    const [gitDir, commonDir] = (await this.#git.output(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).split('\n').map((entry) => path.normalize(entry.trim()));
    return { gitDir, commonDir, linked: gitDir !== commonDir };
  }

  suggestName(kind) {
    return `${path.basename(this.#repo.root)}-backup-${stamp()}${kind === 'bare' ? '.git' : ''}`;
  }

  async create({ kind = 'full', parent } = {}) {
    if (!BACKUP_KINDS.includes(kind)) throw new UsageError('Choose a full backup or a bare backup.');
    const folder = requireFolder(parent, 'where to save the backup');
    const root = path.resolve(this.#repo.root);
    if (inside(folder, root)) throw new UsageError('Save the backup outside the repository, so it stays independent of it.');
    const { linked } = await this.#layout();
    if (kind === 'full' && linked) throw new UsageError('This is a linked worktree. Open the main worktree to make a full backup, or choose a bare backup.');
    const destination = path.join(folder, this.suggestName(kind));
    if (existsSync(destination)) throw new UsageError(`${destination} already exists. Nothing was overwritten; try again in a second.`);
    const expected = await refsOf(this.#git);
    try {
      if (kind === 'full') cpSync(root, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, preserveTimestamps: true });
      else {
        const result = await this.#git.run(['clone', '--mirror', '--no-local', '--quiet', '--', root, destination]);
        if (result.code !== 0) throw new UsageError(`Git could not create the bare backup: ${result.stderr.trim().split('\n').pop()}`);
      }
    } catch (error) {
      if (existsSync(destination)) rmSync(destination, { recursive: true, force: true });
      throw error;
    }
    const verification = await verifyBackup(new GitClient({ cwd: destination, env: this.#git.env, binary: this.#git.binary }), expected);
    return { kind, path: destination, verification };
  }

  async inspect({ path: source } = {}) {
    const folder = requireFolder(source, 'a backup folder');
    const git = new GitClient({ cwd: folder, env: this.#git.env, binary: this.#git.binary });
    const bare = await git.run(['rev-parse', '--is-bare-repository']);
    if (bare.code !== 0) throw new UsageError(`${folder} is not a Git repository or backup.`);
    const top = await git.run(['rev-parse', '--show-toplevel']);
    const isBare = bare.stdout.trim() === 'true';
    if (!isBare && path.resolve(top.stdout.trim()) !== path.resolve(folder)) throw new UsageError('Choose the top folder of the backup.');
    const verification = await verifyBackup(git);
    return { path: folder, kind: isBare ? 'bare' : 'full', verification };
  }

  async restore({ source, parent, name } = {}) {
    const backup = await this.inspect({ path: source });
    const folder = requireFolder(parent, 'where to restore the backup');
    if (typeof name !== 'string' || !/^[^/\\\0:*?"<>|]+$/.test(name.trim()) || name.trim().startsWith('.') ) throw new UsageError('Enter a folder name for the restored repository.');
    const destination = path.join(folder, name.trim());
    if (existsSync(destination) && readdirSync(destination).length) throw new UsageError(`${destination} already exists and is not empty. Choose another name; nothing was overwritten.`);
    if (inside(destination, backup.path) || inside(backup.path, destination)) throw new UsageError('Restore into a folder outside the backup.');
    if (!backup.verification.ok) throw new UsageError('The backup did not pass its integrity check, so it was not restored.');
    try {
      if (backup.kind === 'full') cpSync(backup.path, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, preserveTimestamps: true });
      else {
        const result = await this.#git.run(['clone', '--no-local', '--quiet', '--', backup.path, destination]);
        if (result.code !== 0) throw new UsageError(`Git could not restore the backup: ${result.stderr.trim().split('\n').pop()}`);
      }
    } catch (error) {
      if (existsSync(destination) && !readdirSync(destination).length) rmSync(destination, { recursive: true, force: true });
      throw error;
    }
    return { path: destination, kind: backup.kind };
  }
}
