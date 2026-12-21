import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registrations } from '../src/actions/repo/index.js';
import { WorkflowRunner } from '../src/actions/runner.js';
import { GroupOverview } from '../src/app/group-overview.js';
import { GroupOperations } from '../src/app/group-operations.js';
import { GroupStore } from '../src/app/groups.js';
import { HomeOverview } from '../src/app/home-overview.js';
import { AppWorkspace } from '../src/app/workspace.js';
import { mainDirectory } from '../src/config/repositories.js';
import { WorkflowServices } from '../src/config/services.js';
import { GitClient } from '../src/git/git-client.js';
import { Repository } from '../src/git/repository.js';
import { NotARepositoryError, UsageError, WorkflowError } from '../src/utils/errors.js';
import { GitCapabilities } from '../src/engine/capabilities.js';
import { ExecutionEngine } from '../src/engine/engine.js';
import { ReadWriteLock } from '../src/engine/lock.js';
import { createMemoryLogger } from '../src/utils/logger.js';

const RECENT_LIMIT = 12;

const READ = 'read';
const WRITE = 'write';
const DESTRUCTIVE = 'destructive';

export const WORKSPACE_MODES = Object.freeze({
  state: READ,
  diff: READ,
  diffBlob: READ,
  stage: WRITE,
  stageLines: WRITE,
  bisectStatus: READ,
  rewritePlan: READ,
  rewriteHistory: DESTRUCTIVE,
  bisectStart: WRITE,
  bisectMark: WRITE,
  bisectReset: WRITE,
  unstageLines: WRITE,
  discardLines: DESTRUCTIVE,
  unstage: WRITE,
  scanSecrets: READ,
  previewImpact: READ,
  recoveryList: READ,
  signingStatus: READ,
  configList: READ,
  configAdd: WRITE,
  configSet: WRITE,
  configUnset: WRITE,
  repoFileRead: READ,
  repoFileWrite: WRITE,
  ignorePreview: READ,
  checkPath: READ,
  hooksList: READ,
  hookRead: READ,
  hookWrite: WRITE,
  hookSetEnabled: WRITE,
  hookSetExecutable: WRITE,
  submodules: READ,
  submoduleAdd: WRITE,
  submoduleInit: WRITE,
  submoduleUpdate: WRITE,
  submoduleSync: WRITE,
  submoduleDeinit: DESTRUCTIVE,
  submoduleRemove: DESTRUCTIVE,
  automation: READ,
  automationSave: WRITE,
  automationRemove: WRITE,
  commandRun: WRITE,
  checksRun: WRITE,
  templateFill: READ,
  workflowStep: WRITE,
  lfsStatus: READ,
  lfsInstall: WRITE,
  lfsTrack: WRITE,
  lfsUntrack: WRITE,
  lfsFetch: WRITE,
  lfsPull: WRITE,
  lfsPush: WRITE,
  diagnostics: READ,
  diagnosticsFsck: READ,
  diagnosticsStaleRefs: READ,
  diagnosticsPrune: DESTRUCTIVE,
  diagnosticsGc: DESTRUCTIVE,
  backupCreate: READ,
  backupInspect: READ,
  backupRestore: READ,
  noteGet: READ,
  noteSet: WRITE,
  noteRemove: WRITE,
  archiveName: READ,
  exportArchive: READ,
  signingConfigure: WRITE,
  signingDisable: WRITE,
  verifySignature: READ,
  recoverStash: WRITE,
  commit: WRITE,
  push: WRITE,
  branches: READ,
  branchTree: READ,
  branchDetails: READ,
  createBranch: WRITE,
  switchBranch: WRITE,
  renameBranch: WRITE,
  deleteBranch: DESTRUCTIVE,
  fetch: WRITE,
  pull: WRITE,
  log: READ,
  commitDetails: READ,
  commitDiff: READ,
  fileLog: READ,
  fileDiff: READ,
  blame: READ,
  compare: READ,
  compareDiff: READ,
  stashes: READ,
  stashSave: WRITE,
  stashApply: WRITE,
  stashPop: WRITE,
  stashDrop: DESTRUCTIVE,
  stashDiff: READ,
  conflicts: READ,
  conflictFile: READ,
  resolveConflict: WRITE,
  continueOperation: WRITE,
  abortOperation: DESTRUCTIVE,
  merge: WRITE,
  rebase: WRITE,
  pullFrom: WRITE,
  forecast: READ,
  snapshots: READ,
  stacks: READ,
  releasePlan: READ,
  releaseApply: WRITE,
  stackPlan: READ,
  stackSet: WRITE,
  stackRestack: WRITE,
  stackPush: WRITE,
  snapshotDetails: READ,
  snapshotDiff: READ,
  snapshotCreate: WRITE,
  snapshotSettings: WRITE,
  snapshotRemove: DESTRUCTIVE,
  cherryPick: WRITE,
  revert: WRITE,
  reset: DESTRUCTIVE,
  reflog: READ,
  reflogResetPreview: READ,
  reflogReset: DESTRUCTIVE,
  lastCommit: READ,
  undoLastCommit: DESTRUCTIVE,
  amend: WRITE,
  discard: DESTRUCTIVE,
  cleanPreview: READ,
  cleanContents: READ,
  clean: DESTRUCTIVE,
  restorePreview: READ,
  restoreDiff: READ,
  restore: DESTRUCTIVE,
  worktrees: READ,
  createWorktree: WRITE,
  worktreeRemovePreview: READ,
  removeWorktree: DESTRUCTIVE,
  worktreePrunePreview: READ,
  pruneWorktrees: DESTRUCTIVE,
  forcePush: DESTRUCTIVE,
  deleteRemoteBranch: DESTRUCTIVE,
  tags: READ,
  createTag: WRITE,
  deleteTag: DESTRUCTIVE,
  pushTag: WRITE,
  deleteRemoteTag: DESTRUCTIVE,
  remotes: READ,
  addRemote: WRITE,
  renameRemote: WRITE,
  removeRemote: DESTRUCTIVE,
  setRemoteUrl: WRITE,
});

export const WORKSPACE_METHODS = Object.freeze(Object.keys(WORKSPACE_MODES));

const UNINTERRUPTIBLE = new Set(['releaseApply', 'stackRestack', 'stackPush', 'snapshotRemove', 'automationSave', 'automationRemove', 'lfsInstall', 'lfsTrack', 'lfsUntrack', 'diagnosticsPrune', 'diagnosticsGc', 'backupCreate', 'backupRestore', 'hookWrite', 'hookSetEnabled', 'hookSetExecutable', 'submoduleDeinit', 'submoduleRemove', 'submoduleSync', 'configAdd', 'configSet', 'configUnset', 'repoFileWrite', 'rewriteHistory', 'recoverStash', 'signingConfigure', 'signingDisable', 'noteSet', 'noteRemove', 'bisectStart', 'bisectMark', 'bisectReset', 'stage', 'unstage', 'stageLines', 'unstageLines', 'discardLines', 'commit', 'amend', 'resolveConflict', 'continueOperation', 'abortOperation', 'reset', 'reflogReset', 'undoLastCommit', 'discard', 'clean', 'restore', 'createWorktree', 'removeWorktree', 'pruneWorktrees', 'stashSave', 'stashApply', 'stashPop', 'stashDrop', 'createBranch', 'switchBranch', 'renameBranch', 'deleteBranch', 'createTag', 'deleteTag', 'addRemote', 'renameRemote', 'removeRemote', 'setRemoteUrl']);

const BACKGROUND_FETCH_TIMEOUT = 120_000;

const LABELS = {
  commandRun: 'Run command',
  checksRun: 'Run checks',
  workflowStep: 'Workflow step',
  lfsFetch: 'Download LFS files',
  lfsPull: 'Pull LFS files',
  lfsPush: 'Upload LFS files',
  diagnosticsFsck: 'Check integrity',
  diagnosticsGc: 'Clean up repository',
  backupCreate: 'Back up repository',
  backupRestore: 'Restore backup',
  stage: 'Stage',
  stageLines: 'Stage lines',
  bisectStart: 'Start bisect',
  rewriteHistory: 'Edit history',
  bisectMark: 'Mark commit',
  bisectReset: 'End bisect',
  unstageLines: 'Unstage lines',
  discardLines: 'Discard lines',
  unstage: 'Unstage',
  commit: 'Commit',
  push: 'Push',
  fetch: 'Fetch',
  pull: 'Pull',
  merge: 'Merge',
  rebase: 'Rebase',
  pullFrom: 'Pull from a branch',
  snapshotCreate: 'Snapshot',
  stackSet: 'Stack branch',
  releaseApply: 'Prepare release',
  stackRestack: 'Restack',
  stackPush: 'Push the stack',
  snapshotSettings: 'Snapshot settings',
  snapshotRemove: 'Delete snapshots',
  cherryPick: 'Cherry-pick',
  revert: 'Revert',
  reset: 'Reset',
  reflogReset: 'Reset from the reflog',
  amend: 'Amend',
  discard: 'Discard changes',
  clean: 'Move untracked files to the Trash',
  restore: 'Restore files from a commit',
  createWorktree: 'Create a worktree',
  removeWorktree: 'Remove a worktree',
  pruneWorktrees: 'Forget stale worktrees',
  forcePush: 'Force push',
  continueOperation: 'Continue',
  abortOperation: 'Abort',
};

const labelFor = (method) => LABELS[method] ?? method.replace(/([A-Z])/g, ' $1').replace(/^./, (first) => first.toUpperCase());

export class DesktopSession {
  #env;
  #services;
  #recentFile;
  #groups;
  #overview;
  #groupOperations;
  #workspace = null;
  #session = new ReadWriteLock();
  #engine = new ExecutionEngine();
  #capabilities = new Map();
  #trash;

  constructor({ env, dataDir, trash = null }) {
    this.#env = env;
    this.#trash = trash;
    this.#services = new WorkflowServices(env);
    this.#recentFile = path.join(dataDir, 'recent-repositories.json');
    this.#groups = new GroupStore({ home: this.#services.home, env });
    this.#overview = new GroupOverview({ env, registry: this.#services.registry });
    this.#groupOperations = new GroupOperations({ env, overview: this.#overview });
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

  inspectFolder(dir) {
    return this.#overview.inspect(dir);
  }

  groupPlan(name) {
    return this.#groupOperations.plan(this.#groups.get(name));
  }

  groupRun({ name, path: dir, operation, branch = null, base = null } = {}) {
    return this.#groupOperations.run(this.#groups.get(name), dir, operation, { branch, base });
  }

  groupCommits({ name, author = null, since = null, until = null, branch = null } = {}) {
    return this.#groupOperations.commits(this.#groups.get(name), { author, since, until, branch });
  }

  groupDependencies({ name, path: dir, dependsOn } = {}) {
    return this.#groups.setDependencies(name, dir, dependsOn);
  }

  get repository() {
    return this.#workspace?.repo ?? null;
  }

  get operations() {
    return this.#engine.operations;
  }

  serialized(task) {
    return this.#session.write(task);
  }

  shared(task) {
    return this.#session.read(task);
  }

  async capabilities({ refresh = false } = {}) {
    const git = this.repository?.git ?? new GitClient({ cwd: os.homedir(), env: this.#env });
    const key = `${git.binary}\0${this.repository?.root ?? ''}`;
    if (refresh) this.#capabilities.delete(key);
    if (!this.#capabilities.has(key)) {
      const probe = GitCapabilities.probe(git);
      this.#capabilities.set(key, probe);
      probe.catch(() => this.#capabilities.delete(key));
    }
    return (await this.#capabilities.get(key)).toJSON();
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

  call(method, args) {
    if (!Object.hasOwn(WORKSPACE_MODES, method)) return Promise.reject(new UsageError(`Unknown action "${method}".`));
    return this.shared(() => {
      const workspace = this.#workspace;
      if (!workspace) throw new UsageError('Open a repository first.');
      const { expect = null, ...rest } = args ?? {};
      const mode = WORKSPACE_MODES[method];
      const background = (method === 'fetch' && rest.background === true) || (method === 'snapshotCreate' && rest.reason === 'autosave');
      return this.#engine.run(
        {
          repo: workspace.repo,
          type: method,
          mode,
          label: labelFor(method),
          expect,
          cancellable: !UNINTERRUPTIBLE.has(method),
          timeout: background ? BACKGROUND_FETCH_TIMEOUT : null,
          keep: mode !== READ && !background,
        },
        () => workspace[method](rest),
      );
    });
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
