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

const copy = (group) => ({ name: group.name, repositories: [...group.repositories], dependencies: (group.dependencies ?? []).map((entry) => ({ ...entry })) });

export function findCycle(repositories, dependencies) {
  const edges = new Map(repositories.map((dir) => [dir, []]));
  for (const { repository, dependsOn } of dependencies) edges.get(repository)?.push(dependsOn);
  const state = new Map();
  const stack = [];
  const visit = (node) => {
    state.set(node, 'active');
    stack.push(node);
    for (const next of edges.get(node) ?? []) {
      if (state.get(next) === 'active') return [...stack.slice(stack.indexOf(next)), next];
      if (!state.has(next)) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(node, 'done');
    return null;
  };
  for (const node of repositories) {
    if (!state.has(node)) {
      const found = visit(node);
      if (found) return found;
    }
  }
  return null;
}

export function dependencyOrder(group) {
  const dependencies = group.dependencies ?? [];
  const cycle = findCycle(group.repositories, dependencies);
  if (cycle) throw new UsageError(`The dependencies of "${group.name}" form a loop: ${cycle.map((dir) => path.basename(dir)).join(' → ')}.`);
  const ordered = [];
  const placed = new Set();
  while (ordered.length < group.repositories.length) {
    const ready = group.repositories.find((dir) => !placed.has(dir) && dependencies.every((entry) => entry.repository !== dir || placed.has(entry.dependsOn) || !group.repositories.includes(entry.dependsOn)));
    placed.add(ready);
    ordered.push(ready);
  }
  return ordered;
}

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
    return this.#read().groups.map(copy);
  }

  get(name) {
    return copy(this.#find(this.#read(), name));
  }

  create(name) {
    const data = this.#read();
    const clean = normalizeName(name);
    if (data.groups.some((group) => sameName(group.name, clean))) throw new UsageError(`A group named "${clean}" already exists.`);
    data.groups.push({ name: clean, repositories: [] });
    this.#write(data);
    return { name: clean, repositories: [], dependencies: [] };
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
    return copy(group);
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
    group.dependencies = (group.dependencies ?? []).filter((entry) => entry.repository !== dir && entry.dependsOn !== dir);
    this.#write(data);
  }

  setDependencies(name, dir, dependsOn) {
    const data = this.#read();
    const group = this.#find(data, name);
    if (!group.repositories.includes(dir)) throw new UsageError(`${dir} is not in "${group.name}".`);
    if (!Array.isArray(dependsOn)) throw new UsageError('Choose the repositories it depends on.');
    const targets = [...new Set(dependsOn)];
    for (const target of targets) {
      if (!group.repositories.includes(target)) throw new UsageError(`${target} is not in "${group.name}".`);
      if (target === dir) throw new UsageError('A repository cannot depend on itself.');
    }
    const dependencies = [...(group.dependencies ?? []).filter((entry) => entry.repository !== dir), ...targets.map((target) => ({ repository: dir, dependsOn: target }))];
    const cycle = findCycle(group.repositories, dependencies);
    if (cycle) throw new UsageError(`That would make a loop: ${cycle.map((entry) => path.basename(entry)).join(' → ')}. Nothing was changed.`);
    group.dependencies = dependencies;
    this.#write(data);
    return copy(group);
  }

  moveGroup(name, index) {
    const data = this.#read();
    const group = this.#find(data, name);
    if (!Number.isInteger(index)) throw new UsageError('Choose where to move the group.');
    const target = Math.min(Math.max(index, 0), data.groups.length - 1);
    data.groups = data.groups.filter((other) => other !== group);
    data.groups.splice(target, 0, group);
    this.#write(data);
    return data.groups.map((entry) => entry.name);
  }

  moveRepository({ from, to, dir, keep = false }) {
    const data = this.#read();
    const source = this.#find(data, from);
    const target = this.#find(data, to);
    if (source === target) throw new UsageError(`${path.basename(String(dir))} is already in "${target.name}".`);
    if (!source.repositories.includes(dir)) throw new UsageError(`${dir} is not in "${source.name}".`);
    const already = target.repositories.includes(dir);
    if (already && keep) throw new UsageError(`${path.basename(dir)} is already in "${target.name}".`);
    if (!already) target.repositories.push(dir);
    let dropped = [];
    if (!keep) {
      dropped = (source.dependencies ?? []).filter((entry) => entry.repository === dir || entry.dependsOn === dir);
      source.repositories = source.repositories.filter((entry) => entry !== dir);
      source.dependencies = (source.dependencies ?? []).filter((entry) => !dropped.includes(entry));
    }
    this.#write(data);
    return { from: source.name, to: target.name, moved: !keep, alreadyThere: already, droppedDependencies: dropped.map((entry) => ({ ...entry })) };
  }

  removeFromAll(dir) {
    const data = this.#read();
    const removed = data.groups.filter((group) => group.repositories.includes(dir));
    if (!removed.length) return [];
    for (const group of removed) {
      group.repositories = group.repositories.filter((entry) => entry !== dir);
      group.dependencies = (group.dependencies ?? []).filter((entry) => entry.repository !== dir && entry.dependsOn !== dir);
    }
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
        if (group?.dependencies !== undefined && (!Array.isArray(group.dependencies) || group.dependencies.some((entry) => typeof entry?.repository !== 'string' || typeof entry?.dependsOn !== 'string'))) {
          problems.push(`group ${index + 1} has "dependencies" that are not a list of { repository, dependsOn }`);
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
