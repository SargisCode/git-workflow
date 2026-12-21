import { AccountSettings } from './account.js';
import { ActivityMonitor } from './activity.js';
import { call, expectRepositoryState } from './api.js';
import { AuthScreen } from './auth.js';
import { CloneDialog } from './clone.js';
import { ConflictDialog } from './conflicts.js';
import { GitActions } from './git-actions.js';
import { button, h, icon, monogram, replace } from './dom.js';
import { colorFor, initials, plural, timeAgo } from './format.js';
import { hydrateIcons } from './icons.js';
import { CleanDialog } from './clean.js';
import { ReflogDialog } from './reflog.js';
import { RestoreDialog } from './restore.js';
import { WorktreesDialog } from './worktrees.js';
import { BisectDialog } from './bisect.js';
import { confirmWithPreview } from './impact.js';
import { BlameDialog, CompareDialog, FileHistoryDialog } from './inspect.js';
import { RecoveryDialog } from './recovery.js';
import { SnapshotsDialog } from './snapshots.js';
import { StackActions } from './stacks.js';
import { ReleasePlanner } from './release-plan.js';
import { SigningDialog } from './signing.js';
import { ArchiveDialog } from './notes-archive.js';
import { RepoSettings } from './repo-settings.js';
import { RepoTools } from './repo-tools.js';
import { Automation } from './automation.js';
import { Hosting } from './hosting.js';
import { Updates } from './updates.js';
import { RewriteDialog } from './rewrite.js';
import { closePopover, confirm, dialog, popover, showError, showResult, toast } from './ui.js';
import { BranchesView } from './views/branches.js';
import { ChangesView } from './views/changes.js';
import { GroupView } from './views/group.js';
import { HistoryView } from './views/history.js';
import { ForecastBadge } from './forecast.js';
import { HomeView } from './views/home.js';
import { NoRepositoryView, RemotesView, RepositoryView, TagsView } from './views/repository.js';
import { LogsView } from './views/workspace/logs.js';
import { Sidebar } from './navigation.js';
import { problemsOf } from './workspace/problems.js';
import { StashesView } from './views/stashes.js';
import { DockerView } from './views/workspace/docker.js';
import { EnvironmentsView } from './views/workspace/environments.js';
import { MonitoringView } from './views/workspace/monitoring.js';
import { OverviewView } from './views/workspace/overview.js';
import { ProjectsView } from './views/workspace/projects.js';
import { RunsView } from './views/workspace/runs.js';
import { SettingsView } from './views/workspace/settings.js';
import { TerminalView } from './views/workspace/terminal.js';
import { WorkspaceActions } from './workspace/actions.js';
import { editConfiguration } from './workspace/configuration-editor.js';
import { GitStates } from './workspace/git-states.js';
import { notificationMenu } from './workspace/notifications.js';
import { registerProject } from './workspace/project-dialogs.js';
import { quickOpen } from './workspace/quick-open.js';
import { LIVE, WorkspaceStore } from './workspace/store.js';
import { ws } from './workspace/api.js';

const $ = (id) => document.getElementById(id);
const WORKSPACE_VIEWS = new Set(['overview', 'projects', 'runs', 'terminal', 'docker', 'environments', 'monitoring', 'logs', 'settings']);
const REPOSITORY_VIEWS = new Set(['repository', 'changes', 'history', 'branches', 'remotes', 'stashes', 'tags']);
const PULL_MODES = {
  'ff-only': { label: 'Fast-forward only', detail: 'Safest: refuses if your branch has diverged.' },
  rebase: { label: 'Rebase', detail: 'Replay your local commits on top of the remote ones.' },
  merge: { label: 'Merge', detail: 'Create a merge commit when both sides have new commits.' },
};

const wsQuiet = (operation, args) => ws(operation, args).catch(() => null);

class App {
  state = null;
  branches = { local: [], remote: [] };
  stacks = [];
  stashes = [];
  summary = null;
  view = 'overview';
  group = null;
  groups = [];
  account = null;
  locked = true;
  #auth = new AuthScreen(document.getElementById('auth'), () => this.#enter());
  #views = {
    home: new HomeView(this),
    changes: new ChangesView(this),
    history: new HistoryView(this),
    branches: new BranchesView(this),
    stashes: new StashesView(this),
    repository: new RepositoryView(this),
    remotes: new RemotesView(this),
    tags: new TagsView(this),
    group: new GroupView(this),
    overview: new OverviewView(this),
    projects: new ProjectsView(this),
    runs: new RunsView(this),
    terminal: new TerminalView(this),
    docker: new DockerView(this),
    environments: new EnvironmentsView(this),
    monitoring: new MonitoringView(this),
    logs: new LogsView(this),
    settings: new SettingsView(this),
  };
  #shown = null;
  #returnTo = null;
  #noRepository = new NoRepositoryView(this);
  sidebar = new Sidebar(this, { nav: document.getElementById('sidebar-nav'), foot: document.getElementById('sidebar-foot') });
  store = new WorkspaceStore();
  gitStates = new GitStates(this);
  actions = new WorkspaceActions(this);
  #busy = 0;
  #fetching = false;
  #fetchTimer = null;
  #fetchRoot = null;
  newRemote = new Set();
  git = new GitActions(this);
  reflog = new ReflogDialog(this);
  cleaner = new CleanDialog(this);
  restorer = new RestoreDialog(this);
  worktreeList = new WorktreesDialog(this);
  bisector = new BisectDialog(this);
  rewriter = new RewriteDialog(this);
  fileHistory = new FileHistoryDialog(this);
  blamer = new BlameDialog(this);
  comparer = new CompareDialog(this);
  forecast = new ForecastBadge(this);
  recovery = new RecoveryDialog(this);
  snapshots = new SnapshotsDialog(this);
  stackActions = new StackActions(this);
  releasePlanner = new ReleasePlanner(this);
  signing = new SigningDialog(this);
  archiver = new ArchiveDialog(this);
  settings = new RepoSettings(this);
  tools = new RepoTools(this);
  automation = new Automation(this);
  hosting = new Hosting(this);
  updates = new Updates(this);
  activity = new ActivityMonitor(document.getElementById('activity'));
  fetchStatus = { running: false, error: null, lastFetched: null };
  autoFetch = localStorage.getItem('autoFetch') !== 'off';

  get activeView() {
    return this.needsRepository ? this.#noRepository : this.#views[this.view];
  }

  get needsRepository() {
    return REPOSITORY_VIEWS.has(this.view) && !this.state;
  }

  get inRepository() {
    return REPOSITORY_VIEWS.has(this.view) && Boolean(this.state);
  }

  get inWorkspace() {
    return WORKSPACE_VIEWS.has(this.view);
  }

  call(method, args) {
    return call(method, args);
  }

  error(error) {
    showError(error);
  }

  async start() {
    document.body.classList.add(`platform-${window.gitWorkflow.platform}`);
    hydrateIcons();
    this.#bindChrome();
    window.gitWorkflow.onCommand((command) => this.command(command));
    this.updates.listen();
    this.store.listen(() => !this.locked);
    this.store.subscribe(() => this.#renderWorkspaceStatus());
    this.store.subscribe(({ docker }) => this.#dockerChanged(docker.available));
    this.#watchDocker();
    this.activity.start();
    expectRepositoryState(() => (this.state ? { head: this.state.repository.head ?? null } : null));
    this.#startAutoFetch();
    const status = await call('auth.status');
    if (status.unlocked) await this.#enter();
    else this.#auth.show(status);
    window.gitWorkflow.ready();
  }

  async #enter() {
    this.locked = false;
    this.#auth.hide();
    this.account = await call('account.get');
    this.summary = await call('session.summary');
    this.groups = this.summary.groups.groups;
    if (this.summary.groups.error) showError(this.summary.groups.error);
    this.state = null;
    await this.store.refresh();
    if (this.locked) return;
    void this.#loadDocker();
    this.view = this.#firstView();
    this.#views.home.invalidate();
    await this.refresh();
    await this.updates.refresh();
  }

  #firstView() {
    if (this.#returnTo) return this.#returnTo;
    if (this.summary.repository) return 'changes';
    const page = this.store.data.settings?.general.startupPage ?? 'overview';
    return page === 'git' ? 'home' : page;
  }

  async #lockScreen(reason) {
    if (!this.locked) this.#returnTo = this.view === 'group' ? null : this.view;
    this.locked = true;
    this.#leaveView();
    for (const view of WORKSPACE_VIEWS) this.#views[view].reset?.();
    this.store.reset();
    this.gitStates.reset();
    closePopover();
    replace($('overlay-root'));
    replace($('toasts'));
    replace($('view'));
    replace($('workspace-view'));
    replace($('workspace-status'));
    this.#dockerWasAvailable = false;
    Object.assign(this, { gitOverview: null, dockerContainers: [], state: null, summary: null, account: null, branches: { local: [], remote: [] }, stashes: [], groups: [] });
    $('app').hidden = true;
    this.#auth.show(await call('auth.status'), { reason });
  }

  openCommit(sha) {
    return this.#views.history.openCommit(sha);
  }

  async act(task, success) {
    this.#setBusy(1);
    try {
      const result = await task();
      if (result && typeof result === 'object' && 'ok' in result) return showResult(result, success);
      toast('success', success);
      return true;
    } catch (error) {
      showError(error);
      return false;
    } finally {
      this.#setBusy(-1);
      await this.refresh();
    }
  }

  async refresh() {
    if (this.locked) return;
    const groups = await call('groups.list');
    this.groups = groups.groups;
    if (this.group && !this.groups.some((group) => group.name === this.group)) {
      this.group = null;
      if (this.view === 'group') this.view = 'home';
    }
    if (this.summary?.repository) {
      try {
        const [state, branches, stashes, stacks] = await Promise.all([call('state'), call('branches'), call('stashes'), call('stacks').catch(() => ({ members: [] }))]);
        Object.assign(this, { state, branches, stashes, stacks: stacks.members });
      } catch (error) {
        showError(error);
        if (!this.state) {
          this.summary = await call('session.close');
        }
      }
    } else {
      this.state = null;
    }
    if (this.locked) return;
    $('app').hidden = false;
    this.#renderChrome();
    await this.#renderView();
    if (this.state && this.autoFetch && this.#fetchRoot !== this.state.repository.root) this.fetchNow({ background: true, minAgeMs: 2 * 60_000 });
  }

  async show(view) {
    if (this.locked || !this.#views[view] || view === 'group') return;
    this.#views[view].home?.();
    await this.#go(view);
  }

  routed() {
    if (!this.locked) this.#renderChrome();
  }

  async #go(view) {
    if (this.locked) return;
    if (view === 'home') this.#views.home.invalidate();
    this.view = view;
    closePopover();
    this.#renderChrome();
    await this.#renderView();
    if (view === 'branches' && this.autoFetch) this.fetchNow({ background: true, minAgeMs: 30_000 });
  }

  async searchRepositories() {
    if (this.locked) return;
    if (this.view !== 'home') await this.show('home');
    this.#views.home.focusSearch();
  }

  async showGroup(name) {
    if (this.locked || !this.groups.some((group) => group.name === name)) return;
    closePopover();
    this.group = name;
    this.view = 'group';
    this.#views.group.invalidate();
    $('app').hidden = false;
    this.#renderChrome();
    await this.#renderView();
  }

  openRepository(dir) {
    if (this.state && dir === this.state.repository.root) return this.show('changes');
    return this.#openPath(dir);
  }

  setAutoFetch(enabled) {
    this.autoFetch = enabled;
    localStorage.setItem('autoFetch', enabled ? 'on' : 'off');
    this.#views.branches.fetchStatusChanged?.();
  }

  async fetchNow({ background = false, minAgeMs = 0 } = {}) {
    if (this.locked || !this.state || this.#fetching) return null;
    const hasRemote = this.state.push?.remotes?.length || this.state.repository.upstream;
    if (!hasRemote) return null;
    const root = this.state.repository.root;
    if (this.#fetchRoot !== root) {
      this.#fetchRoot = root;
      this.newRemote = new Set();
      this.fetchStatus = { running: false, error: null, lastFetched: this.state.repository.lastFetched ?? null };
    }
    const last = this.fetchStatus.lastFetched ?? this.state.repository.lastFetched ?? 0;
    if (background && (this.#busy > 0 || Date.now() - last < minAgeMs)) return null;
    this.#fetching = true;
    this.fetchStatus = { ...this.fetchStatus, running: true };
    this.#views.branches.fetchStatusChanged?.();
    if (!background) this.#setBusy(1);
    let result = null;
    try {
      result = await call('fetch', { background });
      this.fetchStatus = { running: false, error: null, lastFetched: result.lastFetched ?? Date.now() };
      for (const name of result.added ?? []) this.newRemote.add(name);
      for (const name of result.removed ?? []) this.newRemote.delete(name);
      if (!background) showResult(result, 'Fetched.');
      else if (result.added?.length) {
        const names = result.added.slice(0, 3).join(', ');
        toast('success', `New on the remote: ${names}${result.added.length > 3 ? ` and ${result.added.length - 3} more` : ''}`, { detail: 'Open Branches to see where they fit.' });
      }
    } catch (error) {
      this.fetchStatus = { ...this.fetchStatus, running: false, error: error.message };
      if (!background) showError(error);
    } finally {
      this.#fetching = false;
      if (!background) this.#setBusy(-1);
    }
    if (this.state?.repository.root !== root || this.locked) return result;
    const changed = Boolean(result?.added?.length || result?.removed?.length);
    if (!background || changed || this.view === 'branches') {
      await this.refresh();
    } else {
      try {
        this.state = await call('state');
        this.#renderChrome();
      } catch {}
    }
    this.#views.branches.fetchStatusChanged?.();
    return result;
  }

  #startAutoFetch() {
    clearInterval(this.#fetchTimer);
    this.#fetchTimer = setInterval(() => {
      if (this.autoFetch && document.visibilityState === 'visible') this.fetchNow({ background: true, minAgeMs: 5 * 60_000 });
    }, 60_000);
    window.addEventListener('focus', () => {
      if (this.autoFetch) this.fetchNow({ background: true, minAgeMs: 2 * 60_000 });
    });
  }

  resolveConflict(file) {
    return new ConflictDialog(this).open(file);
  }

  async continueOperation() {
    const operation = this.state?.repository.operation;
    this.#setBusy(1);
    try {
      const result = await call('continueOperation');
      showResult(result, 'Continued.');
      if (result.summary?.stoppedAgain) await this.show('changes');
    } catch (error) {
      showError(error);
    } finally {
      this.#setBusy(-1);
      await this.refresh();
    }
    return operation;
  }

  async abortOperation() {
    const operation = this.state?.repository.operation;
    const ok = await confirmWithPreview({
      request: { action: 'abortOperation' },
      title: `Abort the ${operation}?`,
      description: `Your conflict resolutions are thrown away and the branch goes back to how it was before the ${operation === 'rebase' ? 'rebase' : 'merge'} started.`,
      confirmLabel: `Abort ${operation}`,
      danger: true,
    });
    if (ok) await this.act(() => call('abortOperation'), 'Aborted.');
  }

  cloneRepository(url = '', { group = null } = {}) {
    return new CloneDialog(this).open(url, { group: this.groups.find((entry) => entry.name === group) ?? null });
  }

  async adoptSummary(summary, { group = null } = {}) {
    this.summary = summary;
    this.state = null;
    if (group && this.groups.some((entry) => entry.name === group)) {
      this.group = group;
      this.view = 'group';
      this.#views.group.invalidate();
    } else {
      this.view = 'changes';
    }
    await this.refresh();
  }

  async openTerminal(id) {
    const opened = this.#views.terminal.open(id);
    if (this.view !== 'terminal') await this.#go('terminal');
    await opened;
  }

  openMonitoring(tab) {
    this.#views.monitoring.open(tab);
    return this.#go('monitoring');
  }

  async openProject(id, tab = 'overview') {
    this.#views.projects.open(id, tab);
    await this.#go('projects');
    await wsQuiet('projects.open', { id });
  }

  openExecution(id) {
    this.#views.runs.open(id);
    return this.#go('runs');
  }

  openRuns(tab, configurationId = null) {
    this.#views.runs.show(tab, configurationId);
    return this.#go('runs');
  }

  async openConfiguration(id) {
    const configuration = this.store.data.configurations.find((entry) => entry.id === id);
    if (configuration) await editConfiguration(this, { configuration });
  }

  openEnvironment(id) {
    this.#views.environments.open(id);
    return this.#go('environments');
  }

  openContainer(id) {
    this.openDocker('containers');
    this.#views.docker.inspect(id);
  }

  openDocker(tab) {
    this.#views.docker.open(tab);
    return this.#go('docker');
  }

  openSettings(category) {
    this.#views.settings.open(category);
    return this.#go('settings');
  }

  openLogs(source) {
    this.#views.logs.open(source);
    return this.#go('logs');
  }

  openActivity(entry) {
    const { kind, id, executionId, projectId } = entry.source ?? {};
    if (executionId && this.store.execution(executionId)) return this.openExecution(executionId);
    if (kind === 'environment' && this.store.data.environments.some((item) => item.id === id)) return this.openEnvironment(id);
    if (kind === 'terminal' && this.store.data.terminals.some((item) => item.id === id)) return this.openTerminal(id);
    if (kind === 'container' || kind === 'docker') return this.openDocker('containers');
    if (kind === 'job') return this.openDocker('jobs');
    if (projectId && this.store.project(projectId)) return this.openProject(projectId);
    if (kind === 'project' && this.store.project(id)) return this.openProject(id);
    return this.openLogs({ kind: 'application', id: 'git-workflow', name: 'Application events' });
  }

  gitOverview = null;
  dockerSummary = null;
  dockerContainers = [];
  #dockerTimer = null;
  #dockerLoading = false;
  #dockerWasAvailable = false;

  #dockerChanged(available) {
    if (this.#dockerWasAvailable === available) return;
    this.#dockerWasAvailable = available;
    void this.#loadDocker();
  }

  async #loadDocker() {
    if (this.locked || this.#dockerLoading) return;
    if (!this.store.data.docker.available) {
      this.dockerSummary = null;
      return;
    }
    this.#dockerLoading = true;
    try {
      const [containers, images] = await Promise.all([ws('containers.list'), ws('images.list').catch(() => [])]);
      const running = containers.filter((entry) => entry.state === 'running').length;
      const changed = JSON.stringify([running, containers.length, images.length]) !== JSON.stringify([this.dockerSummary?.running, this.dockerSummary?.total, this.dockerSummary?.images]);
      this.dockerSummary = { running, stopped: containers.length - running, total: containers.length, images: images.length };
      this.dockerContainers = containers;
      if (changed && this.view === 'overview') this.#views.overview.update();
    } catch {
      this.dockerSummary = null;
    } finally {
      this.#dockerLoading = false;
    }
  }

  #watchDocker() {
    clearInterval(this.#dockerTimer);
    this.#dockerTimer = setInterval(() => document.visibilityState === 'visible' && void this.#loadDocker(), 20_000);
    this.store.onEvent((event) => /^(container|docker|compose)\./.test(event.type) && void this.#loadDocker());
    this.store.onEvent((event) => {
      if (event.type !== 'environment.failed' || !this.store.data.settings?.environments?.openLogOnFailure || this.locked) return;
      this.openLogs({ kind: 'environment', id: event.source.id, name: event.source.name });
    });
  }

  toggleSidebar() {
    this.sidebar.collapsed = !this.sidebar.collapsed;
  }

  async find() {
    if (this.activeView.focusSearch) return this.activeView.focusSearch();
    return this.searchRepositories();
  }

  async openNotification(entry) {
    void wsQuiet('notifications.markRead', { id: entry.id });
    const { executionId, environmentId, projectId, kind } = entry.target ?? {};
    if (executionId && this.store.execution(executionId)) return this.openExecution(executionId);
    if (environmentId) return this.openEnvironment(environmentId);
    if (projectId && this.store.project(projectId)) return this.openProject(projectId);
    return kind === 'docker' || entry.type.startsWith('docker') || entry.type.startsWith('container') ? this.openDocker('containers') : this.show('overview');
  }

  #globalCommands() {
    return {
      'quick-open': () => quickOpen(this),
      'register-project': () => registerProject(this),
      'new-terminal': () => this.actions.openTerminal(),
      'stop-all': () => this.actions.stopAll(),
      quitting: () => toast('info', 'Stopping processes…', { detail: 'Prism quits when they have ended.' }),
      home: () => this.show('overview'),
      repositories: () => this.show('home'),
      'toggle-sidebar': () => this.toggleSidebar(),
      settings: () => this.show('settings'),
      find: () => this.find(),
      'search-repositories': () => this.searchRepositories(),
      'appearance-changed': () => this.#appearanceChanged(),
      account: () => new AccountSettings(this).open(),
      open: () => this.#openRepository(),
      clone: () => this.cloneRepository(),
      init: () => this.createRepository(),
      'new-group': () => this.newGroup(),
      refresh: () => this.reload(),
      activity: () => this.activity.openLog(),
    };
  }

  #repositoryCommands() {
    return {
      close: () => this.#closeRepository(),
      reveal: () => call('shell.reveal'),
      fetch: () => this.fetchNow(),
      pull: () => this.#pull(),
      'pull-from': () => this.git.pullFrom(),
      push: () => this.#push(),
      'new-branch': () => this.newBranch(),
      stash: () => this.#stash(),
      'remove-repository': () => this.removeRepository(this.#mainDirectory()),
      'undo-commit': () => this.git.undoLastCommit(),
      'force-push': () => this.git.forcePush(),
      tags: () => this.show('tags'),
      'new-tag': () => this.git.createTag(),
      remotes: () => this.show('remotes'),
      reflog: () => this.reflog.open(),
      clean: () => this.cleaner.open(),
      worktrees: () => this.worktreeList.open(),
      bisect: () => this.bisector.open(),
      hooks: () => this.tools.hooks(),
      'github-pulls': () => this.hosting.pulls(),
      'github-issues': () => this.hosting.issues(),
      'github-ci': () => this.hosting.ci(),
      'github-releases': () => this.hosting.releases(),
      'github-notifications': () => this.hosting.notifications(),
      automation: () => this.automation.open(),
      lfs: () => this.tools.lfs(),
      diagnostics: () => this.tools.diagnostics(),
      backup: () => this.tools.backup(),
      submodules: () => this.tools.submodules(),
      'git-config': () => this.settings.config(),
      'edit-gitignore': () => this.settings.editFile('gitignore'),
      'edit-gitattributes': () => this.settings.editFile('gitattributes'),
      archive: () => this.archiver.open(),
      signing: () => this.signing.open(),
      recovery: () => this.recovery.open(),
      snapshots: () => this.snapshots.open(),
      'prepare-release': () => this.releasePlanner.open(),
      compare: () => this.comparer.open(),
    };
  }

  async #closeRepository() {
    this.summary = await call('session.close');
    this.state = null;
    if (REPOSITORY_VIEWS.has(this.view)) this.view = 'home';
    return this.refresh();
  }

  async command(command) {
    if (command.startsWith('locked:')) return this.#lockScreen(command.slice(7));
    if (command === 'unlocked') {
      const status = await call('auth.status');
      return status.unlocked && this.locked ? this.#enter() : undefined;
    }
    if (this.locked) return;
    if (command.startsWith('view:')) return this.show(command.slice(5));
    if (command.startsWith('docker:')) return this.openDocker(command.slice(7));
    if (command.startsWith('workspace:notification:')) {
      await this.store.refresh();
      const entry = this.store.data.notifications.find(({ id }) => id === command.slice(23));
      return entry ? this.openNotification(entry) : undefined;
    }
    if (command.startsWith('group:')) return this.showGroup(command.slice(6));
    if (command.startsWith('open-path:')) return this.openRepository(command.slice(10));
    const global = this.#globalCommands();
    if (Object.hasOwn(global, command)) return global[command]();
    if (!this.state) return;
    if (command.startsWith('branch:')) {
      await this.#go('branches');
      return this.#views.branches.openDetails(command.slice(7));
    }
    const commands = this.#repositoryCommands();
    return Object.hasOwn(commands, command) ? commands[command]() : undefined;
  }

  async renameBranch(name) {
    const input = h('input', { type: 'text', value: name, spellcheck: 'false' });
    const to = await dialog({
      title: `Rename “${name}”`,
      body: h('label', { class: 'field' }, 'New name', input),
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Rename', primary: true, disabled: () => !input.value.trim() || input.value.trim() === name, value: () => input.value.trim() },
      ],
    });
    if (to) await this.act(() => call('renameBranch', { from: name, to }), 'Renamed.');
  }

  async deleteBranch(name) {
    const branch = this.branches.local.find((entry) => entry.name === name);
    const ok = await confirmWithPreview({
      request: { action: 'deleteBranch', name },
      title: `Delete “${name}”?`,
      description: branch?.upstream
        ? `Only the local branch is deleted; ${branch.upstream} stays on the remote.`
        : 'This branch exists only on this machine.',
      confirmLabel: 'Delete',
      commitsTitle: 'Only on this branch',
    });
    if (!ok) return;
    this.#setBusy(1);
    try {
      showResult(await call('deleteBranch', { name }), 'Deleted.');
    } catch (error) {
      if (!/Could not delete/.test(error.message)) {
        showError(error);
      } else {
        const force = await confirm({
          title: `“${name}” is not fully merged`,
          description: 'It has commits that no other branch contains. Deleting it anyway makes them hard to recover.',
          confirmLabel: 'Delete anyway',
          danger: true,
        });
        if (force) await call('deleteBranch', { name, force: true }).then((result) => showResult(result, 'Deleted.'), showError);
      }
    } finally {
      this.#setBusy(-1);
      await this.refresh();
    }
  }

  #setBusy(delta) {
    this.#busy += delta;
    document.body.classList.toggle('busy', this.#busy > 0);
    for (const id of ['fetch-button', 'pull-button', 'push-button', 'refresh-button']) $(id).disabled = this.#busy > 0 || $(id).dataset.off === '1';
  }

  async #renderView() {
    const view = this.activeView;
    if (this.#shown !== view) this.#leaveView();
    this.#shown = view;
    this.#renderTitle();
    $('workspace-view').hidden = !this.inWorkspace;
    $('view').hidden = this.inWorkspace;
    await view.render($(this.inWorkspace ? 'workspace-view' : 'view'));
    this.#renderTitle();
  }

  #leaveView() {
    this.#shown?.unmount?.();
    this.#shown = null;
  }

  async reload() {
    await Promise.all([this.refresh(), this.store.refresh(), this.activeView.reload?.()]);
  }

  #renderTitle() {
    const view = this.activeView;
    const title = view.title();
    $('view-title').textContent = title;
    $('view-title').classList.toggle('visually-hidden', Boolean(view.headed));
    document.title = `${title} · Prism`;
    replace($('breadcrumb'), this.#trail(view).map((step) => [step.run ? h('button', { type: 'button', onClick: step.run }, step.label) : h('span', { class: 'crumb' }, step.label), icon('chevronRight')]));
  }

  #trail(view) {
    if (!this.inRepository) return view.trail?.() ?? [];
    const git = { label: 'Git', run: () => this.show('home') };
    if (this.view === 'repository') return [git];
    return [git, { label: this.state.repository.name, run: () => this.show('repository') }];
  }

  refreshStatus() {
    this.#renderWorkspaceStatus();
  }

  retitle() {
    if (!this.locked) this.#renderTitle();
  }

  #route() {
    const { executions, environments, terminals } = this.store.data;
    const live = executions.filter((entry) => LIVE.has(entry.state)).length;
    const failed = this.store.failedRuns().length;
    const active = environments.filter((entry) => !['idle', 'stopped'].includes(entry.status.state));
    const broken = active.some((entry) => entry.status.state === 'failed');
    const shells = terminals.filter((entry) => entry.status === 'active').length;
    const badge = (count, tone, title) => (count ? { count: String(count), tone, title } : null);
    const inGit = this.view === 'group' || REPOSITORY_VIEWS.has(this.view);
    return {
      active: inGit ? 'home' : this.view,
      problems: this.store.loaded ? problemsOf(this).length : null,
      badges: {
        runs: badge(live || failed, !live && failed ? 'bad' : 'ok', `${live} running, ${failed} failed`),
        environments: badge(active.length, broken ? 'bad' : 'ok', `${active.length} active${broken ? ', one or more failed' : ''}`),
        terminal: badge(shells, '', plural(shells, 'open terminal')),
        home: this.state ? badge(this.state.files.length, '', `${plural(this.state.files.length, 'change')} in ${this.state.repository.name}`) : null,
        settings: $('update-button').hidden ? null : { count: '1', tone: 'ok', title: 'an update is available' },
      },
    };
  }

  #renderWorkspaceStatus() {
    if (this.locked) return;
    const { executions, notifications, docker } = this.store.data;
    const live = executions.filter((entry) => LIVE.has(entry.state)).length;
    const failed = this.store.failedRuns().length;
    const unread = notifications.filter((entry) => !entry.readAt).length;
    this.sidebar.render(this.#route());
    $('notifications-count').hidden = !unread;
    $('notifications-button').title = unread ? `${plural(unread, 'new notification')}` : 'Notifications';
    $('notifications-button').setAttribute('aria-label', $('notifications-button').title);
    const connected = docker.available;
    $('docker-status').className = `header-chip ${connected ? 'ok' : 'off'}`;
    $('docker-status-label').textContent = connected ? 'Docker' : 'Docker off';
    $('docker-status').title = connected ? `Docker is connected${docker.engineVersion ? `, engine ${docker.engineVersion}` : ''}` : docker.message || 'Docker is not connected';
    const item = (kind, label, run) => h('button', { type: 'button', class: 'status-line ws-status', onClick: run }, h('span', { class: `dot ${kind}` }), label);
    replace($('workspace-status'), live ? item('ok', `${live} running`, () => this.show('runs')) : null, failed ? item('error', `${failed} failed`, () => this.openRuns('failed')) : null);
  }

  #bindChrome() {
    for (const node of document.querySelectorAll('#repo-nav .nav-item')) node.addEventListener('click', () => this.show(node.dataset.view));
    $('sidebar-toggle').addEventListener('click', () => this.toggleSidebar());
    $('docker-status').addEventListener('click', () => this.openDocker('containers'));
    $('new-terminal-button').addEventListener('click', () => this.actions.openTerminal());
    $('repo-switcher').addEventListener('click', () => this.#repoMenu());
    $('branch-button').addEventListener('click', () => this.#branchMenu());
    $('group-button').addEventListener('click', (event) => this.state && this.groupMenu(event.currentTarget, this.state.repository.root));
    $('fetch-button').addEventListener('click', () => this.command('fetch'));
    $('pull-button').addEventListener('click', () => this.command('pull'));
    $('pull-mode').addEventListener('click', () => this.#pullMenu());
    $('push-button').addEventListener('click', () => this.command('push'));
    $('refresh-button').addEventListener('click', () => this.reload());
    $('quick-open').addEventListener('click', () => quickOpen(this));
    $('quick-open-key').textContent = window.gitWorkflow.platform === 'darwin' ? '⌘K' : 'Ctrl K';
    $('notifications-button').addEventListener('click', (event) => notificationMenu(this, event.currentTarget));
    $('account-button').addEventListener('click', () => this.#accountMenu());
    window.addEventListener('focus', () => !this.locked && this.#busy === 0 && $('overlay-root').childElementCount === 0 && this.refresh());
  }

  async moveGroup(name, index) {
    try {
      await call('groups.move', { name, index });
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  moveGroupMenu(anchor, name) {
    const index = this.groups.findIndex((group) => group.name === name);
    const last = this.groups.length - 1;
    const choices = [
      ['Move to top', 0, index > 0],
      ['Move up', index - 1, index > 0],
      ['Move down', index + 1, index < last],
      ['Move to bottom', last, index < last],
    ];
    popover(anchor, (node, close) =>
      node.append(
        h('div', { class: 'popover-label' }, 'Position of the group'),
        h('div', { class: 'popover-list' }, choices.map(([label, to, enabled]) => h('button', { type: 'button', class: 'popover-item', disabled: !enabled, onClick: () => {
          close();
          void this.moveGroup(name, to);
        } }, h('span', { class: 'grow' }, label)))),
      ),
    );
  }

  #renderGroupButton(root) {
    const memberOf = this.groups.filter((group) => group.repositories.includes(root));
    $('group-label').textContent = this.#groupLabel(memberOf);
    const names = memberOf.map((group) => '“' + group.name + '”').join(', ');
    $('group-button').title = memberOf.length ? `In ${names}. Click to move it to another group` : 'Not in a group. Click to add it to one';
  }

  #groupLabel(memberOf) {
    if (!memberOf.length) return 'No group';
    if (memberOf.length === 1) return memberOf[0].name;
    return `${memberOf.length} groups`;
  }

  groupMenu(anchor, dir) {
    const memberOf = this.groups.filter((group) => group.repositories.includes(dir));
    if (memberOf.length === 1 && this.groups.length > 1) return this.moveRepositoryMenu(anchor, memberOf[0].name, dir);
    const movable = this.groups.length > 1 ? memberOf : [];
    const name = dir.split(/[\\/]/).at(-1);
    const tile = (group) => monogram(group.name, colorFor(group.name), initials(group.name));
    const item = (content, onClick, title = '') => h('button', { type: 'button', class: 'popover-item', title, onClick }, ...content);
    popover(anchor, (node, close) => {
      const run = (task) => () => {
        close();
        void task();
      };
      const others = this.groups.filter((group) => !group.repositories.includes(dir));
      const addLabel = memberOf.length ? 'Also add to' : `Add ${name} to`;
      node.append(
        movable.length ? h('div', { class: 'popover-label' }, `Move ${name} from`) : null,
        movable.length ? h('div', { class: 'popover-list' }, movable.map((group) => item([tile(group), h('span', { class: 'grow' }, group.name), icon('chevron')], run(() => this.moveRepositoryMenu(anchor, group.name, dir)), `Choose where to move it from “${group.name}”`))) : null,
        others.length ? h('div', { class: 'popover-label' }, addLabel) : null,
        others.length ? h('div', { class: 'popover-list' }, others.map((group) => item([tile(group), h('span', { class: 'grow' }, group.name)], run(() => this.addToGroup(group.name, dir))))) : null,
        h('div', { class: 'popover-foot' }, item([icon('plus'), h('span', { class: 'grow' }, 'New group…')], run(() => this.newGroup({ add: dir })))),
      );
    });
  }

  moveRepositoryMenu(anchor, from, dir) {
    const name = dir.split(/[\\/]/).at(-1);
    const others = this.groups.filter((group) => group.name !== from);
    popover(anchor, (node, close) =>
      node.append(
        h('div', { class: 'popover-label' }, `Move ${name} to`),
        h(
          'div',
          { class: 'popover-list' },
          others.map((group) => {
            const there = group.repositories.includes(dir);
            return h(
              'div',
              { class: 'move-row' },
              h(
                'button',
                { type: 'button', class: 'popover-item', title: there ? `Already in “${group.name}”: only removes it from “${from}”` : `Move it from “${from}” to “${group.name}”`, onClick: () => {
                  close();
                  void this.moveRepository(from, group.name, dir);
                } },
                monogram(group.name, colorFor(group.name), initials(group.name)),
                h('span', { class: 'grow' }, group.name),
                there ? h('span', { class: 'muted' }, 'already there') : null,
              ),
              there ? null : h('button', { type: 'button', class: 'popover-item move-also', title: `Keep it in “${from}” and also add it to “${group.name}”`, onClick: () => {
                close();
                void this.moveRepository(from, group.name, dir, { keep: true });
              } }, 'Also add'),
            );
          }),
        ),
      ),
    );
  }

  #movedMessage(name, result, keep) {
    if (keep) return `Added ${name} to “${result.to}”.`;
    if (result.alreadyThere) return `Removed ${name} from “${result.from}”. It was already in “${result.to}”.`;
    return `Moved ${name} to “${result.to}”.`;
  }

  async moveRepository(from, to, dir, { keep = false } = {}) {
    const label = (entry) => entry.split(/[\\/]/).at(-1);
    const name = label(dir);
    const source = this.groups.find((group) => group.name === from);
    const losing = keep ? [] : (source?.dependencies ?? []).filter((entry) => entry.repository === dir || entry.dependsOn === dir);
    if (losing.length) {
      const ok = await confirm({
        title: `Move ${name} to “${to}”?`,
        description: `Dependencies only apply inside one group, so ${losing.length === 1 ? 'this one is' : 'these are'} removed from “${from}”: ${losing.map((entry) => label(entry.repository) + ' depends on ' + label(entry.dependsOn)).join('; ')}.`,
        confirmLabel: 'Move',
      });
      if (!ok) return;
    }
    try {
      const result = await call('groups.moveRepository', { from, to, path: dir, keep });
      toast('success', this.#movedMessage(name, result, keep));
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  #renderAccount() {
    const account = this.account;
    if (!account) return replace($('account-button'));
    $('account-button').title = `${account.username}: account and appearance`;
    $('account-button').setAttribute('aria-label', $('account-button').title);
    replace($('account-button'), h('span', { class: 'account-avatar' }, account.username.slice(0, 1).toUpperCase()));
  }

  #accountMenu() {
    const account = this.account;
    popover($('account-button'), (node, close) => {
      const item = (iconName, label, hint, onClick) => h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), onClick()) }, icon(iconName), h('span', { class: 'grow' }, label), hint ? h('span', { class: 'sub' }, hint) : null);
      node.classList.add('account-menu');
      node.append(
        account
          ? h('div', { class: 'account-menu-head' }, h('span', { class: 'account-avatar large' }, account.username.slice(0, 1).toUpperCase()), h('span', { class: 'repo-text' }, h('span', { class: 'repo-name' }, account.username), h('span', { class: 'account-sub' }, account.github.linked ? `GitHub: @${account.github.login}` : 'Signed in on this computer')))
          : null,
        this.appearancePicker(),
        h('div', { class: 'popover-list' }, item('user', 'Account settings…', null, () => this.command('account')), item('settings', 'Settings', this.#keys(','), () => this.show('settings')), item('lock', 'Lock Prism', '⌘L', () => call('auth.lock'))),
      );
    });
  }

  #keys(key) {
    return window.gitWorkflow.platform === 'darwin' ? `⌘${key}` : `Ctrl+${key}`;
  }

  appearancePicker() {
    const choices = [
      ['system', 'monitor', 'System'],
      ['light', 'sun', 'Light'],
      ['dark', 'moon', 'Dark'],
    ];
    const row = h('div', { class: 'theme-picker', role: 'radiogroup', 'aria-label': 'Appearance' });
    const draw = (current) =>
      replace(
        row,
        choices.map(([theme, iconName, label]) =>
          h('button', { type: 'button', role: 'radio', 'aria-checked': String(current === theme), class: `theme-choice${current === theme ? ' active' : ''}`, title: theme === 'system' ? 'Match the system appearance' : `${label} appearance`, onClick: async () => {
            try {
              draw((await call('appearance.set', { theme })).theme);
            } catch (error) {
              showError(error);
            }
          } }, icon(iconName), h('span', {}, label)),
        ),
      );
    draw(null);
    call('appearance.get').then((status) => draw(status.theme), () => {});
    return h('div', { class: 'theme-row' }, h('span', { class: 'popover-label' }, 'Appearance'), row);
  }

  #appearanceChanged() {
    const open = document.querySelector('.theme-picker');
    if (!open) return;
    call('appearance.get').then((status) => {
      for (const node of open.querySelectorAll('.theme-choice')) node.classList.toggle('active', node.textContent.trim().toLowerCase() === status.theme);
    }, () => {});
  }

  #renderChrome() {
    this.#renderAccount();
    this.#renderWorkspaceStatus();
    this.#renderTitle();
    $('repo-bar').hidden = !this.inRepository;
    for (const node of document.querySelectorAll('#repo-nav .nav-item')) {
      const active = node.dataset.view === this.view;
      node.classList.toggle('active', active);
      if (active) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    }
    if (!this.state) {
      $('repo-name').textContent = 'Open a repository';
      $('repo-path').textContent = 'Recent, groups, clone…';
      replace($('tree-state'));
      $('tree-state').className = 'tree-state';
      replace($('banners'));
      replace($('sidebar-status'));
      this.forecast.update();
      return;
    }
    const { repository, files, push } = this.state;
    $('repo-name').textContent = repository.name;
    $('repo-path').textContent = repository.root;
    $('branch-label').textContent = repository.branch ?? `detached at ${repository.head?.slice(0, 7) ?? '—'}`;
    this.#renderGroupButton(repository.root);

    const badge = (id, count) => {
      $(id).hidden = !count;
      $(id).textContent = count;
    };
    badge('badge-changes', files.length);
    const clean = files.length === 0;
    $('tree-state').className = `tree-state status pill ${clean ? 'green' : 'amber'}`;
    replace($('tree-state'), icon(clean ? 'circleCheck' : 'circleDot'), h('span', {}, clean ? 'Clean working tree' : plural(files.length, 'change')));
    badge('badge-branches', this.branches.local.length);
    badge('badge-stashes', this.stashes.length);

    const ahead = push.available ? push.ahead ?? 0 : 0;
    const behind = repository.behind ?? 0;
    $('push-count').hidden = !ahead;
    $('push-count').textContent = `↑${ahead}`;
    $('pull-count').hidden = !behind;
    $('pull-count').textContent = `↓${behind}`;
    $('push-button').dataset.off = push.available && (ahead > 0 || !repository.upstream) ? '0' : '1';
    $('push-button').title = push.available ? (ahead ? `Push ${plural(ahead, 'commit')} to ${push.destination}` : 'Nothing to push') : push.reason;
    $('pull-button').dataset.off = repository.upstream ? '0' : '1';
    $('pull-button').title = repository.upstream ? `Pull from ${repository.upstream} (${PULL_MODES[this.#pullMode()].label.toLowerCase()})` : 'This branch has no upstream';
    $('fetch-button').dataset.off = push.remotes?.length || repository.upstream ? '0' : '1';
    this.forecast.update();
    this.#setBusy(0);

    const banners = [];
    if (repository.operation) {
      const conflicted = this.state.files.filter((file) => file.conflicted).length;
      const supported = ['merge', 'rebase', 'cherry-pick', 'revert'].includes(repository.operation);
      if (!supported) {
        banners.push(h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `A ${repository.operation} is in progress. Finish or abort it with native Git (`, h('code', {}, `git ${repository.operation} --continue`), ' or ', h('code', {}, '--abort'), ').')));
      } else {
        banners.push(
          h(
            'div',
            { class: `banner ${conflicted ? 'error' : 'ok'}` },
            icon(conflicted ? 'alert' : 'check'),
            h(
              'span',
              { class: 'grow' },
              conflicted
                ? `The ${repository.operation} stopped with conflicts in ${plural(conflicted, 'file')}. Click a file marked X in Changes to resolve it, then continue.`
                : `All conflicts are resolved. Continue the ${repository.operation} to finish it.`,
            ),
            conflicted ? button('Show conflicts', { small: true, onClick: () => this.show('changes') }) : null,
            button(`Abort ${repository.operation}`, { small: true, kind: 'ghost danger', onClick: () => this.abortOperation() }),
            button(`Continue ${repository.operation}`, { small: true, kind: 'primary', disabled: conflicted > 0, onClick: () => this.continueOperation() }),
          ),
        );
      }
    }
    if (repository.bisecting) {
      banners.push(
        h(
          'div',
          { class: 'banner' },
          icon('search'),
          h('span', { class: 'grow' }, 'A bisect is running. Test the checked-out commit, then mark it good or bad.'),
          button('Open bisect', { small: true, kind: 'primary', onClick: () => this.bisector.open() }),
        ),
      );
    }
    for (const warning of repository.warnings) banners.push(h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, warning)));
    replace($('banners'), this.inRepository ? banners : []);

    replace(
      $('sidebar-status'),
      h('button', { type: 'button', class: 'status-line', title: `${repository.root}\nShow the repository`, onClick: () => this.show('repository') }, icon('repo'), repository.name, repository.branch ? ` · ${repository.branch}` : ''),
      this.inRepository ? h('div', { class: 'status-line status-path', title: repository.root }, `\u200e${repository.root}\u200e`) : null,
      h('div', { class: 'status-line' }, h('span', { class: `dot ${repository.registered ? 'ok' : 'warn'}` }), repository.registered ? 'Registered' : 'Not registered'),
      h('div', { class: 'status-line' }, h('span', { class: 'dot' }), `${repository.stagingMode === 'isolated' ? 'Isolated' : 'Shared'} staging`),
      repository.upstream ? h('div', { class: 'status-line' }, h('span', { class: 'dot ok' }), `Tracking ${repository.upstream}`) : null,
    );
  }

  async newGroup({ add = this.state?.repository.root ?? null } = {}) {
    const input = h('input', { type: 'text', placeholder: 'e.g. Shop (frontend + API + admin)', maxlength: '60' });
    const addCurrent = add ? h('input', { type: 'checkbox', checked: true }) : null;
    const request = await dialog({
      title: 'New group',
      description: 'A group collects the repositories that make up one application, so you can see them together.',
      body: [h('label', { class: 'field' }, 'Name', input), addCurrent ? h('label', { class: 'check' }, addCurrent, `Add ${add.split(/[\\/]/).at(-1)}`) : null],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Create group', primary: true, disabled: () => !input.value.trim(), value: () => ({ name: input.value, addCurrent: addCurrent?.checked }) },
      ],
    });
    if (!request) return;
    try {
      const group = await call('groups.create', { name: request.name });
      if (request.addCurrent) await call('groups.add', { group: group.name, path: add });
      toast('success', `Created “${group.name}”.`);
      this.groups = (await call('groups.list')).groups;
      await this.showGroup(group.name);
    } catch (error) {
      showError(error);
    }
  }

  async renameGroup(name) {
    const input = h('input', { type: 'text', value: name, maxlength: '60' });
    const to = await dialog({
      title: `Rename “${name}”`,
      body: h('label', { class: 'field' }, 'New name', input),
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Rename', primary: true, disabled: () => !input.value.trim() || input.value.trim() === name, value: () => input.value },
      ],
    });
    if (!to) return;
    try {
      const group = await call('groups.rename', { from: name, to });
      if (this.group === name) this.group = group.name;
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  async deleteGroup(name) {
    const ok = await confirm({
      title: `Delete “${name}”?`,
      description: 'Only the group is deleted. The repositories, their files and their registrations are not changed.',
      confirmLabel: 'Delete group',
      danger: true,
    });
    if (!ok) return;
    try {
      await call('groups.delete', { name });
      toast('success', `Deleted “${name}”.`);
      if (this.group === name) {
        this.group = null;
        this.view = 'home';
      }
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  async chooseGroupRepositories(name) {
    try {
      const { added, failed } = await call('groups.choose', { group: name });
      if (added.length) toast('success', `Added ${plural(added.length, 'repository', 'repositories')} to “${name}”.`);
      for (const failure of failed) showError(failure);
      if (added.length) await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  async addToGroup(name, dir) {
    try {
      await call('groups.add', { group: name, path: dir });
      toast('success', `Added to “${name}”.`);
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  async removeRepository(dir) {
    let usage;
    try {
      usage = await call('repositories.usage', { path: dir });
    } catch (error) {
      return showError(error);
    }
    const options = [
      usage.recent ? { key: 'recent', label: 'Recent repositories', detail: 'Remove it from the recent list.' } : null,
      usage.registration
        ? { key: 'registration', label: `Registration (${usage.registration})`, detail: 'Delete its components, rules and settings from ~/.git-workflow. Changes staged in its component areas are no longer shown.' }
        : null,
      usage.groups.length ? { key: 'groups', label: `${usage.groups.length === 1 ? 'Group' : 'Groups'}: ${usage.groups.join(', ')}`, detail: `Take it out of ${usage.groups.length === 1 ? 'this group' : 'these groups'}.` } : null,
    ].filter(Boolean);
    if (!options.length) return toast('info', `${usage.name} is not kept anywhere in Prism.`);
    const boxes = Object.fromEntries(options.map((option) => [option.key, h('input', { type: 'checkbox', checked: true })]));
    const request = await dialog({
      title: `Remove ${usage.name} from Prism?`,
      description: usage.exists ? 'The folder, its files and its Git history are not touched.' : 'The folder no longer exists; this only removes what Prism remembers about it.',
      body: [
        h('div', { class: 'remove-path', title: usage.path }, icon('repo'), h('span', {}, usage.path)),
        h(
          'div',
          { class: 'remove-options' },
          options.map((option) => h('label', { class: 'remove-option' }, boxes[option.key], h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, option.label), h('span', { class: 'list-meta wrap' }, option.detail)))),
        ),
        usage.open ? h('div', { class: 'banner' }, icon('info'), h('span', { class: 'grow' }, 'It is open now and will be closed.')) : null,
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        {
          label: 'Remove',
          primary: true,
          kind: 'danger filled',
          disabled: () => !Object.values(boxes).some((box) => box.checked),
          value: () => Object.fromEntries(Object.entries(boxes).map(([key, box]) => [key, box.checked])),
        },
      ],
    });
    if (!request) return;
    try {
      const result = await call('repositories.remove', { path: dir, ...request });
      for (const problem of result.problems) toast('error', problem);
      const parts = [result.removed.recent ? 'the recent list' : null, result.removed.registration ? 'its registration' : null, result.removed.groups.length ? plural(result.removed.groups.length, 'group') : null].filter(Boolean);
      if (parts.length) toast('success', `Removed ${usage.name} from ${parts.join(', ')}.`, { detail: 'The folder was not changed.' });
      if (result.closed) {
        this.state = null;
        if (REPOSITORY_VIEWS.has(this.view)) this.view = 'home';
      }
      this.summary = await call('session.summary');
      this.#views.home.invalidate();
      this.#views.group.invalidate();
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  async removeFromGroup(name, dir) {
    const ok = await confirm({
      title: `Remove ${dir.split('/').at(-1)} from “${name}”?`,
      description: 'The repository itself is not changed; it is only taken out of this group.',
      confirmLabel: 'Remove',
    });
    if (!ok) return;
    try {
      await call('groups.removeRepository', { group: name, path: dir });
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  #pullMode() {
    const mode = localStorage.getItem('pullMode');
    return PULL_MODES[mode] ? mode : 'ff-only';
  }

  #pullMenu() {
    popover($('pull-mode'), (node, close) => {
      node.append(
        h('div', { class: 'popover-label' }, 'When pulling'),
        h(
          'div',
          { class: 'popover-list' },
          Object.entries(PULL_MODES).map(([mode, entry]) =>
            h(
              'button',
              {
                type: 'button',
                class: `popover-item${mode === this.#pullMode() ? ' focus' : ''}`,
                onClick: () => {
                  localStorage.setItem('pullMode', mode);
                  close();
                  this.#renderChrome();
                },
              },
              mode === this.#pullMode() ? icon('check') : h('span', { 'data-icon': '' }),
              h('span', { class: 'grow' }, h('div', {}, entry.label), h('div', { class: 'sub' }, entry.detail)),
            ),
          ),
        ),
        h('div', { class: 'popover-sep' }),
        h(
          'div',
          { class: 'popover-list' },
          h(
            'button',
            { type: 'button', class: 'popover-item pull-from-item', onClick: () => (close(), this.git.pullFrom()) },
            icon('branch'),
            h('span', { class: 'grow' }, h('div', {}, 'Pull from another branch…'), h('div', { class: 'sub' }, 'Merge or rebase another branch into yours.')),
          ),
        ),
      );
    });
  }

  async #pull() {
    const mode = this.#pullMode();
    this.#setBusy(1);
    let result = null;
    try {
      result = await call('pull', { mode });
      if (result?.conflicts) {
        toast('error', result.lines?.[0]?.text ?? 'Pull stopped with conflicts.', { detail: 'Click a conflicted file (marked X) in Changes to resolve it, then continue.' });
      } else {
        showResult(result, 'Pulled.');
      }
    } catch (error) {
      showError(error);
    } finally {
      this.#setBusy(-1);
      await this.refresh();
    }
    if (result?.conflicts) await this.show('changes');
  }

  async #push() {
    const push = this.state.push;
    if (!push.available) return toast('error', 'Cannot push', { detail: push.reason });
    const setUpstream = !this.state.repository.upstream;
    let choice = 'all';
    const choices = push.componentPush ? push.choices : [];
    const body = h('div', { class: 'dialog-body', style: 'padding:0' });
    const draw = () => {
      replace(
        body,
        choices.length
          ? [
              h('div', { class: 'popover-label', style: 'padding:0' }, 'What to push'),
              this.#choiceCard('all', 'Everything', `${plural(push.commits.length, 'commit')}, every component`, choice, (value) => ((choice = value), draw())),
              choices.map((entry) =>
                this.#choiceCard(
                  entry.name,
                  entry.label,
                  `${plural(entry.count, 'commit')} up to ${entry.tip}${entry.dependencies.length ? ` · also pushes ${plural(entry.dependencies.length, 'earlier commit')} it depends on` : ''}`,
                  choice,
                  (value) => ((choice = value), draw()),
                ),
              ),
            ]
          : null,
        push.commits.length
          ? h(
              'div',
              { class: 'card', style: 'padding:8px 12px;max-height:220px;overflow:auto' },
              push.commits.map((commit) => h('div', { class: 'commit-mini' }, h('span', { class: 'sha' }, commit.short), h('span', {}, commit.subject))),
            )
          : h('div', { class: 'diff-note' }, 'No new commits: this publishes the branch.'),
        push.diverged ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `The remote has ${plural(push.behind, 'commit')} you do not have. Pull first, or the push will be rejected. If you rebased, amended or undid commits on purpose, use Force push.`)) : null,
      );
    };
    draw();
    const confirmed = await dialog({
      title: setUpstream ? `Publish “${push.branch}”` : `Push to ${push.destination}`,
      description: setUpstream ? `Creates ${push.destination} and sets it as the upstream.` : undefined,
      body,
      wide: choices.length > 0,
      actions: [
        { label: 'Cancel', value: () => null },
        push.diverged && !setUpstream ? { label: 'Force push…', kind: 'danger', value: () => 'force' } : null,
        { label: setUpstream ? 'Publish' : 'Push', primary: true, value: () => true },
      ].filter(Boolean),
    });
    if (!confirmed) return;
    if (confirmed === 'force') return this.git.forcePush();
    if (!(await this.automation.gate('pre-push'))) return;
    const request = { ...(choice === 'all' ? (choices.length ? { all: true } : {}) : { area: choice }), ...(setUpstream ? { setUpstream: true, remote: push.remote } : {}) };
    await this.act(() => call('push', request), 'Pushed.');
  }

  #choiceCard(value, title, detail, selected, onSelect) {
    return h(
      'label',
      { class: `choice-card${value === selected ? ' selected' : ''}` },
      h('input', { type: 'radio', name: 'push-choice', checked: value === selected, onChange: () => onSelect(value) }),
      h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, title), h('div', { class: 'list-meta' }, detail)),
    );
  }

  #branchMenu() {
    popover($('branch-button'), (node, close) => {
      const search = h('input', { type: 'text', placeholder: 'Find or create a branch…', spellcheck: 'false' });
      const list = h('div', { class: 'popover-list' });
      const switchTo = (name) => {
        close();
        this.act(() => call('switchBranch', { name }), 'Switched.');
      };
      const draw = () => {
        const query = search.value.trim().toLowerCase();
        const local = this.branches.local.filter((branch) => branch.name.toLowerCase().includes(query));
        const localNames = new Set(this.branches.local.map((branch) => branch.name));
        const remote = this.branches.remote.filter((branch) => branch.name.toLowerCase().includes(query) && !localNames.has(branch.name.slice(branch.remote.length + 1)));
        replace(
          list,
          local.length ? h('div', { class: 'popover-label' }, 'Local') : null,
          local.map((branch) =>
            h(
              'button',
              { type: 'button', class: 'popover-item', onClick: () => (branch.current ? close() : switchTo(branch.name)) },
              branch.current ? icon('check') : icon('branch'),
              h('span', { class: 'grow branch-name' }, branch.name),
              branch.ahead ? h('span', { class: 'sub' }, `↑${branch.ahead}`) : null,
              branch.behind ? h('span', { class: 'sub' }, `↓${branch.behind}`) : null,
            ),
          ),
          remote.length ? h('div', { class: 'popover-label' }, 'Remote') : null,
          remote.slice(0, 30).map((branch) => h('button', { type: 'button', class: 'popover-item', onClick: () => switchTo(branch.name) }, icon('fetch'), h('span', { class: 'grow branch-name' }, branch.name))),
          !local.length && !remote.length ? h('div', { class: 'diff-note' }, 'No matching branch.') : null,
        );
      };
      search.addEventListener('input', draw);
      search.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        const first = list.querySelector('.popover-item');
        if (first) first.click();
        else if (search.value.trim()) {
          close();
          this.newBranch({ name: search.value.trim() });
        }
      });
      draw();
      node.append(
        h('div', { class: 'popover-search' }, search),
        list,
        h('div', { class: 'popover-foot' }, h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), this.newBranch({ name: search.value.trim() })) }, icon('plus'), h('span', { class: 'grow' }, 'New branch…'))),
      );
    });
  }

  async newBranch({ name: initial = '', from: initialFrom = null, commit = null } = {}) {
    const local = this.branches.local;
    const remote = this.branches.remote;
    const current = local.find((branch) => branch.current);
    const localNames = new Set(local.map((branch) => branch.name));
    const sources = [
      ...(commit ? [{ ref: commit.sha, label: `${commit.short} ${commit.subject}`, kind: 'commit', branch: { sha: commit.short, subject: commit.subject, date: commit.date } }] : []),
      ...local.map((branch) => ({ ref: branch.name, label: branch.name, kind: 'local', branch })),
      ...remote.map((branch) => ({ ref: branch.name, label: branch.name, kind: 'remote', branch, short: branch.name.slice(branch.remote.length + 1) })),
    ];
    const findSource = (ref) => sources.find((source) => source.ref === ref) ?? null;
    let source = findSource(initialFrom) ?? (current ? findSource(current.name) : sources[0] ?? null);
    const suggestName = (entry) => (entry?.kind === 'remote' && !localNames.has(entry.short) ? entry.short : '');
    let nameTouched = Boolean(initial);
    let trackTouched = false;

    const name = h('input', { type: 'text', value: initial || suggestName(source), placeholder: 'feature/my-change', spellcheck: 'false', autocomplete: 'off' });
    const nameNote = h('div', { class: 'field-note' });
    const filter = h('input', { type: 'text', placeholder: 'Filter branches', spellcheck: 'false' });
    const list = h('div', { class: 'source-list', role: 'listbox' });
    const startsAt = h('div', { class: 'source-start' });
    const checkout = h('input', { type: 'checkbox', checked: true });
    const track = h('input', { type: 'checkbox' });
    const trackLabel = h('span', {});
    const trackRow = h('label', { class: 'check' }, track, trackLabel);
    const stack = h('input', { type: 'checkbox' });
    const stackLabel = h('span', {});
    const stackRow = h('label', { class: 'check' }, stack, stackLabel);
    let stackTouched = false;
    const dirtyNote = h('div', { class: 'field-note' });
    const dirty = (this.state?.files ?? []).length;

    const problem = () => {
      const value = name.value.trim();
      if (!value) return 'Enter a name for the branch.';
      if (localNames.has(value)) return `A branch “${value}” already exists.`;
      if (/\s/.test(value)) return 'Branch names cannot contain spaces.';
      if (/^[-/.]|[/.]$|\.\.|\/\/|@\{|[~^:?*[\\\x00-\x1f\x7f]|\.lock(\/|$)/.test(value) || value === '@') return 'That is not a valid branch name.';
      if (!source) return 'Choose a branch to start from.';
      return null;
    };
    const renderList = () => {
      const query = filter.value.trim().toLowerCase();
      const shown = sources.filter((entry) => !query || entry.label.toLowerCase().includes(query));
      const group = (kind, title) => {
        const items = shown.filter((entry) => entry.kind === kind);
        if (!items.length) return null;
        return [
          h('div', { class: 'source-group' }, title),
          items.map((entry) =>
            h(
              'button',
              {
                type: 'button',
                role: 'option',
                class: `source-item${entry === source ? ' active' : ''}`,
                onClick: () => select(entry),
                onDblclick: () => (select(entry), name.focus()),
              },
              icon(entry.kind === 'remote' ? 'fetch' : entry.kind === 'commit' ? 'history' : entry.branch.current ? 'check' : 'branch'),
              h('span', { class: 'grow branch-name' }, entry.label),
              entry.kind === 'local' && entry.branch.current ? h('span', { class: 'tag green' }, 'current') : null,
              this.newRemote.has(entry.ref) ? h('span', { class: 'tag green' }, 'new') : null,
              h('span', { class: 'sha' }, entry.branch.sha),
            ),
          ),
        ];
      };
      replace(list, group('commit', 'Commit'), group('local', 'Local branches'), group('remote', 'Remote branches'), shown.length ? null : h('div', { class: 'source-empty' }, 'No branch matches.'));
    };
    const sync = () => {
      const issue = name.value.trim() ? problem() : null;
      nameNote.textContent = issue ?? '';
      nameNote.classList.toggle('bad', Boolean(issue));
      name.classList.toggle('invalid', Boolean(issue));
      replace(
        startsAt,
        source
          ? [h('span', { class: 'muted' }, 'Starts at '), h('span', { class: 'sha' }, source.branch.sha), ' ', h('span', { class: 'source-subject' }, source.branch.subject), source.branch.date ? h('span', { class: 'muted' }, ` · ${timeAgo(source.branch.date)}`) : null]
          : 'Choose a branch to start from.',
      );
      const remoteSource = source?.kind === 'remote';
      trackRow.hidden = !remoteSource;
      if (remoteSource) {
        if (!trackTouched) track.checked = name.value.trim() === source.short;
        replace(trackLabel, `Track ${source.ref}`, h('span', { class: 'muted' }, track.checked ? ' · Pull gets its new commits' : ' · the new branch has no upstream until you push it'));
      }
      const localSource = source?.kind === 'local';
      stackRow.hidden = !localSource;
      if (localSource) {
        if (!stackTouched) stack.checked = this.stacks.some((entry) => entry.branch === source.ref);
        replace(stackLabel, `Stack on ${source.ref}`, h('span', { class: 'muted' }, ' · Restack keeps it on top when that branch changes'));
      }
      dirtyNote.hidden = !(dirty && checkout.checked);
      dirtyNote.textContent = `Your ${plural(dirty, 'uncommitted change')} come${dirty === 1 ? 's' : ''} along to the new branch.`;
    };
    const select = (entry) => {
      source = entry;
      if (!nameTouched) name.value = suggestName(entry);
      renderList();
      sync();
      list.dispatchEvent(new Event('change', { bubbles: true }));
    };
    name.addEventListener('input', () => ((nameTouched = Boolean(name.value)), sync()));
    filter.addEventListener('input', renderList);
    checkout.addEventListener('change', sync);
    track.addEventListener('change', () => ((trackTouched = true), sync()));
    stack.addEventListener('change', () => {
      stackTouched = true;
      sync();
    });
    renderList();
    sync();
    requestAnimationFrame(() => list.querySelector('.source-item.active')?.scrollIntoView({ block: 'nearest' }));

    const shown = dialog({
      title: 'New branch',
      description: commit ? 'Start a branch at this commit, or from any local or remote branch.' : 'Start a branch from any local or remote branch.',
      initialFocus: name,
      body: [
        h('label', { class: 'field' }, 'Name', name, nameNote),
        h('div', { class: 'field' }, h('span', {}, 'Start from'), filter, list, startsAt),
        trackRow,
        stackRow,
        h('label', { class: 'check' }, checkout, 'Switch to the new branch'),
        dirtyNote,
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        {
          label: 'Create branch',
          primary: true,
          disabled: () => Boolean(problem()),
          value: () => {
            const stacked = source.kind === 'local' && stack.checked;
            return { name: name.value.trim(), from: source.kind === 'local' && source.branch.current && !stacked ? null : source.ref, checkout: checkout.checked, track: source.kind === 'remote' && track.checked, stack: stacked };
          },
        },
      ],
    });
    const request = await shown;
    if (!request) return false;
    return this.act(() => call('createBranch', request), request.checkout ? 'Created and switched.' : 'Created.');
  }

  async #stash() {
    const message = h('input', { type: 'text', placeholder: 'What are these changes? (optional)' });
    const untracked = h('input', { type: 'checkbox', checked: true });
    const request = await dialog({
      title: 'Stash changes',
      description: 'Your uncommitted changes are set aside and the working tree is reset to the last commit.',
      body: [h('label', { class: 'field' }, 'Message', message), h('label', { class: 'check' }, untracked, 'Include new (untracked) files')],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Stash', primary: true, value: () => ({ message: message.value, includeUntracked: untracked.checked }) },
      ],
    });
    if (request) await this.act(() => call('stashSave', request), 'Stashed.');
  }

  async createRepository() {
    try {
      const summary = await call('session.create');
      if (!summary) return;
      this.summary = summary;
      this.state = null;
      this.view = 'changes';
      await this.refresh();
      toast('success', 'Created the repository', { detail: 'Add files, stage them and make the first commit.' });
    } catch (error) {
      showError(error);
    }
  }

  async #openRepository() {
    try {
      const summary = await call('session.choose');
      if (!summary) return;
      this.summary = summary;
      this.state = null;
      this.view = 'changes';
      await this.refresh();
    } catch (error) {
      showError(error);
    }
  }

  async #openPath(dir) {
    try {
      this.summary = await call('session.open', { path: dir });
      this.state = null;
      this.view = 'changes';
      await this.refresh();
    } catch (error) {
      showError(error);
      this.summary = await call('session.summary');
      await this.refresh();
    }
  }

  #repoMenu() {
    popover($('repo-switcher'), (node, close) => {
      const current = this.state?.repository.root;
      const recent = (this.summary?.recent ?? []).filter((dir) => dir !== current);
      const memberOf = this.groups.filter((group) => group.repositories.includes(current));
      const others = this.groups.filter((group) => !group.repositories.includes(current));
      const groupItem = (iconName, label, onClick) => h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), onClick()) }, icon(iconName), h('span', { class: 'grow' }, label));
      node.append(
        h(
          'div',
          { class: 'popover-list' },
          recent.length ? h('div', { class: 'popover-label' }, 'Recent') : null,
          recent.map((dir) => this.#repoItem(dir, () => (close(), this.#openPath(dir)))),
          current && memberOf.length ? h('div', { class: 'popover-label' }, 'In groups') : null,
          current ? memberOf.map((group) => groupItem('apps', group.name, () => this.showGroup(group.name))) : null,
          current && others.length ? h('div', { class: 'popover-label' }, 'Add to group') : null,
          current ? others.map((group) => groupItem('plus', group.name, () => this.addToGroup(group.name, current))) : null,
        ),
        h(
          'div',
          { class: 'popover-foot' },
          h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), this.#openRepository()) }, icon('folder'), h('span', { class: 'grow' }, 'Open repository…')),
          h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), this.cloneRepository()) }, icon('fetch'), h('span', { class: 'grow' }, 'Clone repository…')),
          h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), this.createRepository()) }, icon('plus'), h('span', { class: 'grow' }, 'New repository…')),
          current ? h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), this.show('remotes')) }, icon('remote'), h('span', { class: 'grow' }, 'Remotes')) : null,
          current ? h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), this.show('tags')) }, icon('tag'), h('span', { class: 'grow' }, 'Tags')) : null,
          current ? h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), call('shell.reveal')) }, icon('repo'), h('span', { class: 'grow' }, 'Reveal in Finder')) : null,
          current ? h('button', { type: 'button', class: 'popover-item danger', onClick: () => (close(), this.removeRepository(this.#mainDirectory())) }, icon('trash'), h('span', { class: 'grow' }, 'Remove from Prism…')) : null,
        ),
      );
    });
  }

  #mainDirectory() {
    return this.state?.repository.mainDirectory ?? this.state?.repository.root;
  }

  #repoItem(dir, onClick, kind = 'popover-item') {
    const parts = dir.split('/');
    return h('button', { type: 'button', class: kind, onClick, title: dir }, icon('repo', 'repo-icon'), h('span', { class: 'grow repo-text' }, h('span', { class: 'repo-name' }, parts.at(-1)), h('span', { class: 'repo-path' }, dir)));
  }

}

new App().start().catch((error) => showError(error));
