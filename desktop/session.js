import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registrations } from '../src/actions/repo/index.js';
import { WorkflowRunner } from '../src/actions/runner.js';
import { GroupOverview } from '../src/app/group-overview.js';
import { GroupStore } from '../src/app/groups.js';
import { HomeOverview } from '../src/app/home-overview.js';
import { AppWorkspace } from '../src/app/workspace.js';
import { mainDirectory } from '../src/config/repositories.js';
import { WorkflowServices } from '../src/config/services.js';
import { GitClient } from '../src/git/git-client.js';
import { Repository } from '../src/git/repository.js';
import { NotARepositoryError, UsageError, WorkflowError } from '../src/utils/errors.js';
import { createMemoryLogger } from '../src/utils/logger.js';

const RECENT_LIMIT = 12;

export const WORKSPACE_METHODS = Object.freeze([
  'state',
  'diff',
  'stage',
  'unstage',
  'commit',
  'push',
  'branches',
  'branchTree',
  'branchDetails',
  'createBranch',
  'switchBranch',
  'renameBranch',
  'deleteBranch',
  'fetch',
  'pull',
  'log',
  'commitDetails',
  'commitDiff',
  'stashes',
  'stashSave',
  'stashApply',
  'stashPop',
  'stashDrop',
  'stashDiff',
  'conflicts',
  'conflictFile',
  'resolveConflict',
  'continueOperation',
  'abortOperation',
  'merge',
  'rebase',
  'cherryPick',
  'revert',
  'reset',
  'lastCommit',
  'undoLastCommit',
  'amend',
  'discard',
  'forcePush',
  'deleteRemoteBranch',
  'tags',
  'createTag',
  'deleteTag',
  'pushTag',
  'deleteRemoteTag',
  'remotes',
  'addRemote',
  'renameRemote',
  'removeRemote',
  'setRemoteUrl',
]);

export class DesktopSession {
  #env;
  #services;
  #recentFile;
  #groups;
  #overview;
  #workspace = null;
  #queue = Promise.resolve();
  #trash;

  constructor({ env, dataDir, trash = null }) {
    this.#env = env;
    this.#trash = trash;
    this.#services = new WorkflowServices(env);
    this.#recentFile = path.join(dataDir, 'recent-repositories.json');
    this.#groups = new GroupStore({ home: this.#services.home, env });
    this.#overview = new GroupOverview({ env, registry: this.#services.registry });
  }

  get groups() {
    return this.#groups;
  }

  groupsSummary() {
    try {
      return { groups: this.#groups.list(), error: null, file: this.#services.home.display(this.#groups.file) };
    } catch (error) {
      return { groups: [], error: { message: error.message, problems: error.problems ?? [] }, file: this.#services.home.display(this.#groups.file) };
    }
  }

  async homeOverview() {
    const { groups, error } = this.groupsSummary();
    const registered = await this.#registered();
    const overview = await new HomeOverview({ overview: this.#overview }).describe({ groups, recent: this.recent(), registered });
    return { ...overview, groupsError: error, current: this.repository?.root ?? null };
  }

  async isKnownRepository(dir) {
    if (typeof dir !== 'string' || !dir) return false;
    if (this.recent().includes(dir)) return true;
    if ((await this.#registered()).some((entry) => entry.path === dir)) return true;
    return this.groupsSummary().groups.some((group) => group.repositories.includes(dir));
  }

  groupOverview(name) {
    return this.#overview.describe(this.#groups.get(name));
  }

  get repository() {
    return this.#workspace?.repo ?? null;
  }

  serialized(task) {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  async summary() {
    const repo = this.repository;
    return {
      repository: repo ? { root: repo.root, name: path.basename(repo.root) } : null,
      recent: this.recent(),
      registered: await this.#registered(),
      groups: this.groupsSummary(),
    };
  }

  async open(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new UsageError('Choose a folder.');
    if (!existsSync(dir)) {
      this.#forget(dir);
      throw new UsageError(`The folder no longer exists: ${dir}`);
    }
    let repo;
    try {
      repo = await Repository.open(new GitClient({ cwd: dir, env: this.#env }));
    } catch (error) {
      if (error instanceof NotARepositoryError) {
        throw new WorkflowError(`${dir} is not a Git repository.`, { hint: 'Choose the folder of a cloned or initialized repository.' });
      }
      throw error;
    }
    this.#workspace = new AppWorkspace({ repo, services: this.#services, env: this.#env, trash: this.#trash });
    this.#remember(repo.root);
    return this.summary();
  }

  close() {
    this.#workspace = null;
  }

  async repositoryUsage(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new UsageError('Choose a repository.');
    const repo = this.repository;
    const open = Boolean(repo && (repo.root === dir || mainDirectory(repo) === dir));
    const main = open ? mainDirectory(repo) : dir;
    const recentPaths = [...new Set(open ? [repo.root, main] : [dir])].filter((entry) => this.#recentRaw().includes(entry));
    const registration = (await this.#registered()).find((entry) => entry.path === main) ?? null;
    let groups = [];
    try {
      groups = this.#groups.groupsOf(main);
    } catch {}
    return {
      path: main,
      name: path.basename(main),
      exists: existsSync(main),
      open,
      recent: recentPaths.length > 0,
      recentPaths,
      registration: registration?.name ?? null,
      groups,
    };
  }

  async removeRepository({ path: dir, recent = false, registration = false, groups = false } = {}) {
    const usage = await this.repositoryUsage(dir);
    dir = usage.path;
    const removed = { recent: false, registration: null, groups: [] };
    const problems = [];
    if (registration && usage.registration) {
      const logger = createMemoryLogger();
      const cwd = usage.exists ? dir : os.homedir();
      const runner = new WorkflowRunner({ cwd, env: this.#env, logger, services: this.#services });
      const code = await runner.run('repo', { subcommand: 'unregister', target: dir, yes: true });
      if (code === 0) removed.registration = usage.registration;
      else problems.push(logger.lines.find((line) => line.level === 'error')?.text ?? 'The registration could not be removed.');
    }
    if (groups && usage.groups.length) removed.groups = this.#groups.removeFromAll(dir);
    if (recent && usage.recent) {
      for (const entry of usage.recentPaths) this.#forget(entry);
      removed.recent = true;
    }
    const closed = usage.open && (recent || registration || groups) && !problems.length;
    if (closed) this.close();
    return { removed, closed, problems };
  }

  async register() {
    const repo = this.#requireRepository();
    const logger = createMemoryLogger();
    const runner = new WorkflowRunner({ cwd: repo.root, env: this.#env, logger, services: this.#services });
    const code = await runner.run('repo', { subcommand: 'register', target: mainDirectory(repo), yes: true });
    return { ok: code === 0, code, lines: logger.lines.filter((line) => line.level !== 'raw') };
  }

  async call(method, args) {
    if (!WORKSPACE_METHODS.includes(method)) throw new UsageError(`Unknown action "${method}".`);
    this.#requireRepository();
    return this.#workspace[method](args ?? {});
  }

  recent() {
    return this.#recentRaw().filter((entry) => existsSync(entry));
  }

  #recentRaw() {
    try {
      const list = JSON.parse(readFileSync(this.#recentFile, 'utf8'));
      return Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : [];
    } catch {
      return [];
    }
  }

  #remember(root) {
    this.#writeRecent([root, ...this.recent().filter((entry) => entry !== root)].slice(0, RECENT_LIMIT));
  }

  #forget(root) {
    this.#writeRecent(this.#recentRaw().filter((entry) => entry !== root));
  }

  #writeRecent(list) {
    mkdirSync(path.dirname(this.#recentFile), { recursive: true });
    writeFileSync(this.#recentFile, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
  }

  #requireRepository() {
    if (!this.#workspace) throw new UsageError('Open a repository first.');
    return this.#workspace.repo;
  }

  async #registered() {
    try {
      const entries = await new Registrations(this.#services).describe();
      return entries
        .filter((entry) => !entry.error)
        .flatMap((entry) => entry.paths.map((dir) => ({ name: entry.name, path: dir, exists: existsSync(dir) })));
    } catch {
      return [];
    }
  }
}
