import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WorkflowHome } from '../config/home.js';

export const STATE_VERSION = 1;

const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export function statePath(repo) {
  return path.join(new WorkflowHome(repo.git?.env ?? process.env).stateDir, `${repo.id}.json`);
}

function pruneOldStates(directory, keep, now = Date.now()) {
  try {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      if (file === keep || !/^[0-9a-f]{64}\.json$/.test(name)) continue;
      if (now - statSync(file).mtimeMs > PRUNE_AFTER_MS) rmSync(file, { force: true });
    }
  } catch {}
}

export class SelectionStore {
  #file;

  constructor(repo) {
    this.#file = path.join(new WorkflowHome(repo.git?.env ?? process.env).stateDir, `${repo.id}.json`);
  }

  get file() {
    return this.#file;
  }

  static create(fields, now = new Date()) {
    return {
      version: STATE_VERSION,
      repositoryId: fields.repositoryId,
      branch: fields.branch ?? null,
      head: fields.head ?? null,
      area: fields.area,
      scope: fields.scope ?? null,
      fileCount: fields.fileCount ?? 0,
      ...(fields.paths ? { paths: fields.paths, label: fields.label ?? null } : {}),
      createdAt: now.toISOString(),
    };
  }

  save(state) {
    const file = this.#file;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    pruneOldStates(path.dirname(file), file);
  }

  load() {
    let text;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { status: 'missing' };
      return { status: 'corrupt', error: error.message };
    }
    try {
      return { status: 'ok', state: JSON.parse(text) };
    } catch (error) {
      return { status: 'corrupt', error: error.message };
    }
  }

  clear() {
    rmSync(this.#file, { force: true });
  }
}
