import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { GitError, NotARepositoryError, WorkflowError } from '../utils/errors.js';
import { BranchLineage } from './branch-lineage.js';
import { BranchService } from './branches.js';
import { CommitService } from './commits.js';
import { ConflictResolver } from './conflicts.js';
import { GitIndex } from './git-index.js';
import { HistoryService } from './history.js';
import { BisectService } from './bisect.js';
import { HistoryRewriteService } from './rewrite.js';
import { InspectService } from './inspect.js';
import { SecretScanService } from './secrets.js';
import { ImpactService } from './impact.js';
import { ConflictForecast } from './forecast.js';
import { SnapshotService } from './snapshots.js';
import { StackService } from './stacks.js';
import { RecoveryService } from './recovery.js';
import { SigningService } from './signing.js';
import { NotesService } from './notes.js';
import { ArchiveService } from './archive.js';
import { ConfigEditorService } from './config-editor.js';
import { RepoFilesService } from './repo-files.js';
import { HooksService } from './hooks.js';
import { SubmodulesService } from './submodules.js';
import { LfsService } from './lfs.js';
import { DiagnosticsService } from './diagnostics.js';
import { BackupService } from './backup.js';
import { BlobService } from './blobs.js';
import { PartialStagingService } from './partial.js';
import { CleanService } from './clean.js';
import { ReflogService } from './reflog.js';
import { RestoreService } from './restore.js';
import { WorktreeService } from './worktrees.js';
import { RemoteService } from './remote.js';
import { StashService } from './stashes.js';
import { SyncService } from './sync.js';
import { TagService } from './tags.js';

export const MIN_GIT_VERSION = [2, 31, 0];

export function parseGitVersion(text) {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

export function versionAtLeast(version, minimum) {
  for (let i = 0; i < minimum.length; i += 1) {
    if (version[i] !== minimum[i]) return version[i] > minimum[i];
  }
  return true;
}

function safeRealpath(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export class Repository {
  root;
  gitDir;
  commonDir;
  prefix;
  id;
  git;

  #index;
  #commits;
  #remotes;
  #branches;
  #lineage;
  #history;
  #stashes;
  #sync;
  #conflicts;
  #tags;
  #forecast;
  #snapshots;
  #stacks;
  #reflog;
  #clean;
  #restore;
  #worktrees;
  #blobs;
  #partial;
  #bisect;
  #rewrite;
  #inspect;
  #secrets;
  #impact;
  #recovery;
  #signing;
  #notes;
  #archive;
  #configEditor;
  #repoFiles;
  #hooks;
  #submodules;
  #lfs;
  #diagnostics;
  #backup;

  constructor({ root, gitDir, commonDir, prefix, id, git }) {
    Object.assign(this, { root, gitDir, commonDir, prefix, id, git });
  }

  static async open(git) {
    const versionResult = await git.run(['--version']);
    const version = parseGitVersion(versionResult.stdout);
    if (versionResult.code !== 0 || !version) {
      throw new WorkflowError(`Could not determine the Git version (${git.binary} --version).`);
    }
    if (!versionAtLeast(version, MIN_GIT_VERSION)) {
      throw new WorkflowError(`Git ${version.join('.')} is too old; ${MIN_GIT_VERSION.join('.')} or newer is required.`, {
        hint: 'Upgrade Git (macOS: "brew install git"; Linux: your distribution package manager).',
      });
    }

    const result = await git.run([
      'rev-parse',
      '--path-format=absolute',
      '--is-bare-repository',
      '--is-inside-work-tree',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
      '--show-prefix',
    ]);
    if (result.code !== 0) {
      if (/not a git repository/i.test(result.stderr)) throw new NotARepositoryError(git.cwd);
      if (/must be run in a work tree/i.test(result.stderr)) {
        throw new WorkflowError('This command must be run inside a working tree, not inside the .git directory.', {
          hint: 'Change to the repository root (cd ..) and try again.',
        });
      }
      throw new GitError(`Could not inspect the repository: ${result.stderr.trim()}`, {
        args: ['rev-parse'],
        code: result.code,
        stderr: result.stderr,
      });
    }

    const [bare, insideWorkTree, root, gitDir, commonDir, prefix = ''] = result.stdout.replace(/\n$/, '').split('\n');
    if (bare === 'true' || insideWorkTree !== 'true') {
      throw new WorkflowError('This is a bare repository or not inside a working tree.', {
        hint: 'Run the workflow from a checked-out working tree.',
      });
    }

    const realRoot = safeRealpath(root);
    const realCommon = safeRealpath(commonDir);
    return new Repository({
      root: realRoot,
      gitDir: safeRealpath(gitDir),
      commonDir: realCommon,
      prefix,
      id: createHash('sha256').update(`${realCommon}\0${realRoot}`).digest('hex'),
      git: git.at(realRoot),
    });
  }

  get index() {
    return (this.#index ??= new GitIndex(this.git));
  }

  get commits() {
    return (this.#commits ??= new CommitService(this));
  }

  get remotes() {
    return (this.#remotes ??= new RemoteService(this));
  }

  get lineage() {
    return (this.#lineage ??= new BranchLineage(this));
  }

  get branches() {
    return (this.#branches ??= new BranchService(this));
  }

  get reflog() {
    return (this.#reflog ??= new ReflogService(this));
  }

  get clean() {
    return (this.#clean ??= new CleanService(this));
  }

  get restore() {
    return (this.#restore ??= new RestoreService(this));
  }

  get blobs() {
    return (this.#blobs ??= new BlobService(this));
  }

  get notes() {
    return (this.#notes ??= new NotesService(this));
  }

  get configEditor() {
    return (this.#configEditor ??= new ConfigEditorService(this));
  }

  get hooks() {
    return (this.#hooks ??= new HooksService(this));
  }

  get lfs() {
    return (this.#lfs ??= new LfsService(this));
  }

  get diagnostics() {
    return (this.#diagnostics ??= new DiagnosticsService(this));
  }

  get backup() {
    return (this.#backup ??= new BackupService(this));
  }

  get submodules() {
    return (this.#submodules ??= new SubmodulesService(this));
  }

  get repoFiles() {
    return (this.#repoFiles ??= new RepoFilesService(this));
  }

  get archive() {
    return (this.#archive ??= new ArchiveService(this));
  }

  get signing() {
    return (this.#signing ??= new SigningService(this));
  }

  get recovery() {
    return (this.#recovery ??= new RecoveryService(this));
  }

  get impact() {
    return (this.#impact ??= new ImpactService(this));
  }

  get secrets() {
    return (this.#secrets ??= new SecretScanService(this));
  }

  get inspect() {
    return (this.#inspect ??= new InspectService(this));
  }

  get rewrite() {
    return (this.#rewrite ??= new HistoryRewriteService(this));
  }

  get bisect() {
    return (this.#bisect ??= new BisectService(this));
  }

  get partial() {
    return (this.#partial ??= new PartialStagingService(this));
  }

  get worktrees() {
    return (this.#worktrees ??= new WorktreeService(this));
  }

  get history() {
    return (this.#history ??= new HistoryService(this));
  }

  get stashes() {
    return (this.#stashes ??= new StashService(this));
  }

  get sync() {
    return (this.#sync ??= new SyncService(this));
  }

  get conflicts() {
    return (this.#conflicts ??= new ConflictResolver(this));
  }

  get tags() {
    return (this.#tags ??= new TagService(this));
  }

  get forecast() {
    if (!this.#forecast) this.#forecast = new ConflictForecast(this);
    return this.#forecast;
  }

  get snapshots() {
    if (!this.#snapshots) this.#snapshots = new SnapshotService(this);
    return this.#snapshots;
  }

  get stacks() {
    if (!this.#stacks) this.#stacks = new StackService(this);
    return this.#stacks;
  }

  async currentBranch() {
    const result = await this.git.run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (result.code === 0) return result.stdout.trim();
    if (result.code === 1) return null;
    throw new GitError(`Could not read the current branch: ${result.stderr.trim()}`, { code: result.code });
  }

  async headCommit() {
    const result = await this.git.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  operationInProgress() {
    const has = (name) => existsSync(path.join(this.gitDir, name));
    if (has('MERGE_HEAD')) return 'merge';
    if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
    if (has('REVERT_HEAD')) return 'revert';
    if (has('rebase-merge') || has('rebase-apply/rebasing')) return 'rebase';
    if (has('rebase-apply/applying')) return 'am';
    if (has('rebase-apply')) return 'rebase';
    return null;
  }

  async configValue(key) {
    const result = await this.git.run(['config', '--get', key]);
    if (result.code === 0) return result.stdout.trim();
    if (result.code === 1) return null;
    throw new GitError(`Could not read Git configuration "${key}": ${result.stderr.trim()}`, { code: result.code });
  }
}
