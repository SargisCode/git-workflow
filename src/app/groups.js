import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { mainDirectory } from '../config/repositories.js';
import { GitClient } from '../git/git-client.js';
import { Repository } from '../git/repository.js';
import { writeAtomic } from '../staging/directory.js';
import { ConfigError, NotARepositoryError, UsageError, WorkflowError } from '../utils/errors.js';

const VERSION = 1;
const MAX_NAME = 60;

function normalizeName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new UsageError('Enter a group name.');
  const trimmed = name.trim().replace(/\s+/g, ' ');
  if (trimmed.length > MAX_NAME) throw new UsageError(`A group name has at most ${MAX_NAME} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new UsageError('A group name cannot contain control characters.');
  return trimmed;
}

const sameName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;

export class GroupStore {
  #file;
  #env;

  constructor({ home, env }) {
    this.#file = home.groupsFile;
    this.#env = env;
  }

  get file() {
    return this.#file;
  }

  list() {
    return this.#read().groups.map((group) => ({ name: group.name, repositories: [...group.repositories] }));
  }

  get(name) {
    const group = this.#find(this.#read(), name);
    return { name: group.name, repositories: [...group.repositories] };
  }

  create(name) {
    const data = this.#read();
    const clean = normalizeName(name);
    if (data.groups.some((group) => sameName(group.name, clean))) throw new UsageError(`A group named "${clean}" already exists.`);
    data.groups.push({ name: clean, repositories: [] });
    this.#write(data);
    return { name: clean, repositories: [] };
  }

  rename(from, to) {
    const data = this.#read();
    const group = this.#find(data, from);
    const clean = normalizeName(to);
    if (data.groups.some((other) => other !== group && sameName(other.name, clean))) {
      throw new UsageError(`A group named "${clean}" already exists.`);
    }
    group.name = clean;
    this.#write(data);
    return { name: clean, repositories: [...group.repositories] };
  }

  remove(name) {
    const data = this.#read();
    const group = this.#find(data, name);
    data.groups = data.groups.filter((other) => other !== group);
    this.#write(data);
  }

  async addRepository(name, dir) {
    const root = await this.#repositoryRoot(dir);
    const data = this.#read();
    const group = this.#find(data, name);
    if (group.repositories.includes(root)) throw new UsageError(`${path.basename(root)} is already in "${group.name}".`);
    group.repositories.push(root);
    this.#write(data);
    return root;
  }

  removeRepository(name, dir) {
    const data = this.#read();
    const group = this.#find(data, name);
    if (!group.repositories.includes(dir)) throw new UsageError(`${dir} is not in "${group.name}".`);
    group.repositories = group.repositories.filter((entry) => entry !== dir);
    this.#write(data);
  }

  removeFromAll(dir) {
    const data = this.#read();
    const removed = data.groups.filter((group) => group.repositories.includes(dir));
    if (!removed.length) return [];
    for (const group of removed) group.repositories = group.repositories.filter((entry) => entry !== dir);
    this.#write(data);
    return removed.map((group) => group.name);
  }

  groupsOf(dir) {
    return this.#read().groups.filter((group) => group.repositories.includes(dir)).map((group) => group.name);
  }

  async #repositoryRoot(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new UsageError('Choose the folder of a repository.');
    try {
      return mainDirectory(await Repository.open(new GitClient({ cwd: dir, env: this.#env })));
    } catch (error) {
      if (error instanceof NotARepositoryError || error.code === 'ENOENT') {
        throw new WorkflowError(`${dir} is not a Git repository.`, { hint: 'Choose the folder of a cloned or initialized repository.' });
      }
      throw error;
    }
  }

  #find(data, name) {
    const group = typeof name === 'string' ? data.groups.find((entry) => sameName(entry.name, name.trim())) : null;
    if (!group) throw new UsageError(`There is no group named "${name}".`);
    return group;
  }

  #read() {
    if (!existsSync(this.#file)) return { version: VERSION, groups: [] };
    let data;
    try {
      data = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch (error) {
      throw new ConfigError(`The groups file ${this.#file} is not valid JSON: ${error.message}`);
    }
    const problems = [];
    if (data?.version !== VERSION) problems.push(`"version" must be ${VERSION}`);
    if (!Array.isArray(data?.groups)) problems.push('"groups" must be a list');
    else {
      data.groups.forEach((group, index) => {
        if (typeof group?.name !== 'string' || !group.name.trim()) problems.push(`group ${index + 1} needs a "name"`);
        if (!Array.isArray(group?.repositories) || group.repositories.some((entry) => typeof entry !== 'string' || !path.isAbsolute(entry))) {
          problems.push(`group ${index + 1} needs "repositories" as a list of absolute paths`);
        }
      });
    }
    if (problems.length) throw new ConfigError(`The groups file ${this.#file} is invalid.`, { problems });
    return data;
  }

  #write(data) {
    mkdirSync(path.dirname(this.#file), { recursive: true });
    writeAtomic(this.#file, `${JSON.stringify({ version: VERSION, groups: data.groups }, null, 2)}\n`);
  }
}
