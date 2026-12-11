import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WorkflowHome } from '../config/home.js';

/** File name of an area index: "<component>.index". */
const AREA_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\.index$/;
// A leading dot: component names start with a letter or digit, so no "<name>.json" area
// metadata file can ever have this name.
const OWNER_FILE = '.owner.json';
// Written by an earlier development version. It can also be the metadata of a component
// named "repository", so it is only read as an owner record when it has no "base".
const LEGACY_OWNER_FILE = 'repository.json';

/** Write a file atomically (private temp file, then rename), mode 0600. */
export function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

/** The staging id of a working tree (as Repository.open computes it: real common dir + real root). */
export const worktreeId = (commonDir, root) => createHash('sha256').update(`${commonDir}\0${root}`).digest('hex');

/**
 * The directory that holds one working tree's staging areas, outside the repository:
 *
 *   ~/.git-workflow/state/staging/<worktree id>/
 *     <component>.index   a normal Git index
 *     <component>.json    { area, base: <tree id> }
 *     .owner.json         { root }: the working tree it belongs to (to follow a move)
 *     .lock               held while staging or committing
 */
export class StagingDirectory {
  #path;

  /** @param {string} dir */
  constructor(dir) {
    this.#path = dir;
  }

  /** The parent of every working tree's staging directory. */
  static baseFor(repo) {
    return path.join(new WorkflowHome(repo.git?.env ?? process.env).stateDir, 'staging');
  }

  /** @param {{ id: string, git?: { env?: NodeJS.ProcessEnv } }} repo */
  static of(repo) {
    return new StagingDirectory(path.join(StagingDirectory.baseFor(repo), repo.id));
  }

  get path() {
    return this.#path;
  }

  get lockFile() {
    return path.join(this.#path, '.lock');
  }

  get exists() {
    return existsSync(this.#path);
  }

  /** Index and metadata files of one area. */
  filesOf(name) {
    return { index: path.join(this.#path, `${name}.index`), meta: path.join(this.#path, `${name}.json`) };
  }

  /** Create the directory (private) and record which working tree it belongs to. */
  ensure(root) {
    mkdirSync(this.#path, { recursive: true, mode: 0o700 });
    this.recordOwner(root);
  }

  /** Record the owning working tree (once), so the areas can follow it when it is moved. */
  recordOwner(root) {
    const owner = path.join(this.#path, OWNER_FILE);
    if (!existsSync(owner)) writeAtomic(owner, JSON.stringify({ root }));
  }

  /** The working-tree root this directory belongs to, or null when unknown. */
  owner() {
    for (const name of [OWNER_FILE, LEGACY_OWNER_FILE]) {
      try {
        const owner = JSON.parse(readFileSync(path.join(this.#path, name), 'utf8'));
        if (owner && typeof owner.root === 'string' && owner.base === undefined) return owner.root;
      } catch {
        // missing or unreadable: try the next name
      }
    }
    return null;
  }

  /** Names of the areas stored here (configured or not), sorted. */
  areas() {
    if (!this.exists) return [];
    return readdirSync(this.#path)
      .map((name) => AREA_FILE.exec(name)?.[1])
      .filter(Boolean)
      .sort();
  }

  /**
   * Move this directory to `target`, owned by `root`. An existing target is replaced only
   * when it is empty (no areas, no lock): staging areas are never merged.
   * @param {StagingDirectory} target
   * @param {string} root
   * @returns {string | null} why it was not moved
   */
  moveTo(target, root) {
    if (target.exists) {
      const contents = readdirSync(target.path).filter((name) => name !== OWNER_FILE);
      if (contents.length) {
        return `${target.path} already exists (${contents.includes('.lock') ? 'a staging operation is running' : 'it has its own staging areas'}); the old ones are in ${this.#path}`;
      }
      rmSync(target.path, { recursive: true, force: true });
    }
    renameSync(this.#path, target.path);
    writeAtomic(path.join(target.path, OWNER_FILE), JSON.stringify({ root }));
    if (target.owner() === root) target.#dropLegacyOwner();
    return null;
  }

  #dropLegacyOwner() {
    const legacy = path.join(this.#path, LEGACY_OWNER_FILE);
    try {
      const old = JSON.parse(readFileSync(legacy, 'utf8'));
      if (old && old.base === undefined) rmSync(legacy, { force: true });
    } catch {
      // not there, or the metadata of a component named "repository": keep it
    }
  }
}
