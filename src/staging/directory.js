import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WorkflowHome } from '../config/home.js';

const AREA_FILE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\.index$/;
const OWNER_FILE = '.owner.json';
const LEGACY_OWNER_FILE = 'repository.json';

export function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

export const worktreeId = (commonDir, root) => createHash('sha256').update(`${commonDir}\0${root}`).digest('hex');

export class StagingDirectory {
  #path;

  constructor(dir) {
    this.#path = dir;
  }

  static baseFor(repo) {
    return path.join(new WorkflowHome(repo.git?.env ?? process.env).stateDir, 'staging');
  }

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

  filesOf(name) {
    return { index: path.join(this.#path, `${name}.index`), meta: path.join(this.#path, `${name}.json`) };
  }

  ensure(root) {
    mkdirSync(this.#path, { recursive: true, mode: 0o700 });
    this.recordOwner(root);
  }

  recordOwner(root) {
    const owner = path.join(this.#path, OWNER_FILE);
    if (!existsSync(owner)) writeAtomic(owner, JSON.stringify({ root }));
  }

  owner() {
    for (const name of [OWNER_FILE, LEGACY_OWNER_FILE]) {
      try {
        const owner = JSON.parse(readFileSync(path.join(this.#path, name), 'utf8'));
        if (owner && typeof owner.root === 'string' && owner.base === undefined) return owner.root;
      } catch {}
    }
    return null;
  }

  areas() {
    if (!this.exists) return [];
    return readdirSync(this.#path)
      .map((name) => AREA_FILE.exec(name)?.[1])
      .filter(Boolean)
      .sort();
  }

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
    } catch {}
  }
}
