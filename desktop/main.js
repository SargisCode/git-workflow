import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, Notification, powerMonitor, protocol, safeStorage, session, shell, systemPreferences } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Appearance } from '../src/app/appearance.js';
import { parseCloneSource, RepositoryCloner, repositoryName } from '../src/app/clone.js';
import { GITHUB } from '../src/app/github.js';
import { GitHubProvider, hostingTarget, isGitHubWebUrl } from '../src/app/hosting.js';
import { UsageError } from '../src/utils/errors.js';
import { initRepository } from '../src/app/init.js';
import { classifyError } from '../src/engine/classify.js';
import { AuthController } from './auth.js';
import { configureGraphics, prepareEnvironment } from './environment.js';
import { QuitGuard } from './quit.js';
import { DesktopSession } from './session.js';
import { Updater } from './updater.js';
import { vendorFile } from './vendor.js';
import { WorkspaceBridge } from './workspace.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RENDERER = path.join(HERE, 'renderer');
const ORIGIN = 'app://git-workflow';
const DEV = process.argv.includes('--dev');
const SMOKE = process.argv.find((arg) => arg.startsWith('--smoke='))?.slice('--smoke='.length) ?? null;
const SHOTS = process.argv.find((arg) => arg.startsWith('--screenshots='))?.slice('--screenshots='.length) ?? null;
const THEME = process.argv.find((arg) => arg.startsWith('--theme='))?.slice('--theme='.length) ?? null;
const OPEN = process.argv.find((arg) => arg.startsWith('--repo='))?.slice('--repo='.length) ?? null;

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

app.setName('git-workflow');
app.setAboutPanelOptions({ applicationName: 'Prism', applicationVersion: app.getVersion() });
configureGraphics(app);
const DATA_DIR = app.isPackaged ? null : (process.argv.find((arg) => arg.startsWith('--data-dir='))?.slice('--data-dir='.length) ?? null);
if (DATA_DIR) app.setPath('userData', path.resolve(DATA_DIR));
if (SMOKE) app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'git-workflow-smoke-')));
prepareEnvironment(process.env);
const WORKSPACE_ENV = { ...process.env };

let window = null;
let desktop = null;
let auth = null;
let cloner = null;
let updater = null;
let appearance = null;
let workspace = null;
let quitGuard = null;

function windowStateFile() {
  return path.join(app.getPath('userData'), 'window.json');
}

function loadWindowState() {
  try {
    const state = JSON.parse(readFileSync(windowStateFile(), 'utf8'));
    if (Number.isFinite(state.width) && Number.isFinite(state.height)) return state;
  } catch {}
  return { width: 1360, height: 860 };
}

function saveWindowState() {
  if (!window || window.isDestroyed() || window.isMinimized()) return;
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(windowStateFile(), JSON.stringify({ ...window.getNormalBounds(), maximized: window.isMaximized() }));
}

function serveRenderer(request) {
  const url = new URL(request.url);
  if (url.host !== 'git-workflow') return new Response('Not found', { status: 404 });
  const vendored = vendorFile(url.pathname);
  if (vendored) return net.fetch(pathToFileURL(vendored).toString());
  const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  const file = path.normalize(path.join(RENDERER, relative));
  if (!file.startsWith(`${RENDERER}${path.sep}`)) return new Response('Not found', { status: 404 });
  return net.fetch(pathToFileURL(file).toString());
}

function toError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    hint: error?.hint ?? null,
    problems: Array.isArray(error?.problems) ? error.problems : [],
    code: error?.name === 'AuthError' ? 'auth' : null,
    category: classifyError(error).category,
    retryAfterMs: Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : 0,
  };
}

async function chooseRepository() {
  const result = await dialog.showOpenDialog(window, {
    title: 'Open a Git repository',
    buttonLabel: 'Open',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return desktop.open(result.filePaths[0]);
}

async function createRepository() {
  const result = await dialog.showOpenDialog(window, {
    title: 'Choose a folder for the new repository',
    message: 'Pick an empty folder, or a project folder that is not under Git yet.',
    buttonLabel: 'Create Repository',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  await initRepository({ dir: result.filePaths[0], env: process.env });
  return desktop.open(result.filePaths[0]);
}

async function chooseGroupRepositories(group) {
  const result = await dialog.showOpenDialog(window, {
    title: `Add repositories to “${group}”`,
    buttonLabel: 'Add',
    properties: ['openDirectory', 'multiSelections'],
  });
  if (result.canceled) return { added: [], failed: [] };
  const added = [];
  const failed = [];
  for (const dir of result.filePaths) {
    try {
      added.push(await desktop.groups.addRepository(group, dir));
    } catch (error) {
      failed.push({ path: dir, ...toError(error) });
    }
  }
  return { added, failed };
}

async function revealKnownRepository(dir) {
  if (!(await desktop.isKnownRepository(dir))) throw new Error('That folder is not one of your repositories.');
  shell.showItemInFolder(dir);
  return true;
}

function revealGroupRepository(group, dir) {
  if (!desktop.groups.get(group).repositories.includes(dir)) throw new Error('That folder is not in the group.');
  shell.showItemInFolder(dir);
  return true;
}

const APP_METHODS = {
  'session.summary': () => desktop.summary(),
  'session.open': (args) => desktop.open(args?.path),
  'session.choose': () => chooseRepository(),
  'session.create': () => createRepository(),
  'session.close': () => {
    desktop.close();
    return desktop.summary();
  },
  'session.register': () => desktop.register(),
  'home.overview': () => desktop.homeOverview(),
  'repositories.usage': (args) => desktop.repositoryUsage(args?.path),
  'repositories.remove': (args) => desktop.removeRepository({ path: args?.path, recent: args?.recent === true, registration: args?.registration === true, groups: args?.groups === true }),
  'groups.list': () => desktop.groupsSummary(),
  'groups.create': (args) => desktop.groups.create(args?.name),
  'groups.rename': (args) => desktop.groups.rename(args?.from, args?.to),
  'groups.delete': (args) => desktop.groups.remove(args?.name),
  'groups.choose': (args) => chooseGroupRepositories(args?.group),
  'groups.add': (args) => desktop.groups.addRepository(args?.group, args?.path),
  'groups.removeRepository': (args) => desktop.groups.removeRepository(args?.group, args?.path),
  'appearance.get': () => appearance.status(),
  'appearance.set': (args) => appearance.set(args?.theme),
  'groups.move': (args) => desktop.groups.moveGroup(args?.name, args?.index),
  'groups.moveRepository': (args) => desktop.groups.moveRepository({ from: args?.from, to: args?.to, dir: args?.path, keep: args?.keep === true }),
  'groups.overview': (args) => desktop.groupOverview(args?.name),
  'groups.reveal': (args) => revealGroupRepository(args?.group, args?.path),
  'groups.plan': (args) => desktop.groupPlan(args?.name),
  'groups.run': (args) => desktop.groupRun(args ?? {}),
  'groups.commits': (args) => desktop.groupCommits(args ?? {}),
  'groups.dependencies': (args) => desktop.groupDependencies(args ?? {}),
  'repositories.reveal': (args) => revealKnownRepository(args?.path),
  'shell.reveal': () => {
    if (desktop.repository) shell.showItemInFolder(desktop.repository.root);
    return true;
  },
  'engine.capabilities': (args) => desktop.capabilities({ refresh: args?.refresh === true }),
  'clipboard.writeText': (args) => copyText(args?.text),
  'clipboard.readText': () => clipboard.readText().slice(0, CLIPBOARD_LIMIT),
};

const CLIPBOARD_LIMIT = 1024 * 1024;

function copyText(text) {
  if (typeof text !== 'string' || !text || text.length > CLIPBOARD_LIMIT) throw new Error('Nothing to copy.');
  clipboard.writeText(text);
  return true;
}

const SHARED_APP_METHODS = new Set(['session.summary', 'home.overview', 'groups.list', 'groups.overview', 'groups.plan', 'groups.commits', 'repositories.usage', 'repositories.reveal', 'groups.reveal', 'shell.reveal', 'engine.capabilities', 'clipboard.writeText', 'clipboard.readText']);

const OPERATION_METHODS = {
  'operations.active': () => desktop.operations.active({ repository: desktop.repository?.root ?? null }),
  'operations.history': (args) => desktop.operations.history({ repository: args?.all === true ? null : desktop.repository?.root ?? null, limit: args?.limit }),
  'operations.get': (args) => desktop.operations.get(args?.id),
  'operations.cancel': (args) => desktop.operations.cancel(args?.id),
  'operations.clearHistory': () => desktop.operations.clearHistory(),
};

const PUBLIC_METHODS = {
  'auth.status': () => auth.status(),
  'auth.setup': (args) => auth.setup({ username: args?.username, password: args?.password }),
  'auth.signIn': (args) => auth.signIn({ username: args?.username, password: args?.password }),
  'auth.touchId': () => auth.touchId(),
  'auth.reset': () => {
    const status = auth.reset();
    desktop.close();
    return status;
  },
};

function openGitHubVerification() {
  const link = auth.pendingLink;
  if (!link) throw new Error('Start linking GitHub first.');
  clipboard.writeText(link.userCode);
  shell.openExternal(GITHUB.verificationUrl);
  return true;
}

function cloneSettingsFile() {
  return path.join(app.getPath('userData'), 'clone.json');
}

function defaultCloneParent() {
  if (SMOKE) return mkdtempSync(path.join(os.tmpdir(), 'git-workflow-smoke-clone-'));
  try {
    const saved = JSON.parse(readFileSync(cloneSettingsFile(), 'utf8')).parent;
    if (typeof saved === 'string' && path.isAbsolute(saved) && existsSync(saved) && statSync(saved).isDirectory()) return saved;
  } catch {}
  const home = os.homedir();
  return ['Developer', 'Projects', 'projects', 'src', 'code', 'Code'].map((name) => path.join(home, name)).find((dir) => existsSync(dir) && statSync(dir).isDirectory()) ?? home;
}

function rememberCloneParent(parent) {
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(cloneSettingsFile(), JSON.stringify({ parent }), { mode: 0o600 });
}

async function chooseCloneParent(current) {
  const result = await dialog.showOpenDialog(window, {
    title: 'Choose where to clone',
    buttonLabel: 'Choose',
    defaultPath: typeof current === 'string' && path.isAbsolute(current) ? current : defaultCloneParent(),
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

function clonePreview(url) {
  try {
    const source = parseCloneSource(url);
    return { ok: true, name: repositoryName(source), url: source.display, kind: source.kind, host: source.host };
  } catch (error) {
    return { ok: false, ...toError(error) };
  }
}

async function cloneRepository(args) {
  const result = await cloner.clone({ url: args?.url, parent: args?.parent, name: args?.name });
  rememberCloneParent(path.dirname(result.path));
  return { cloned: result, summary: await desktop.serialized(() => desktop.open(result.path)) };
}

async function chooseWorktreeParent(current) {
  const result = await dialog.showOpenDialog(window, {
    title: 'Choose where to put the worktree',
    buttonLabel: 'Choose',
    defaultPath: typeof current === 'string' && path.isAbsolute(current) ? current : undefined,
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

async function chooseArchiveFile(name, extension) {
  const safe = typeof name === 'string' && /^[\w.-]{1,120}$/.test(name) ? name : 'archive';
  const ext = ['.zip', '.tar.gz', '.tar'].includes(extension) ? extension : '.zip';
  const result = await dialog.showSaveDialog(window, {
    title: 'Save archive',
    buttonLabel: 'Save',
    defaultPath: path.join(app.getPath('downloads'), `${safe}${ext}`),
    filters: [{ name: ext.slice(1).toUpperCase(), extensions: [ext.split('.').pop()] }],
  });
  return result.canceled ? null : result.filePath ?? null;
}

async function chooseBackupFolder(purpose, current) {
  const titles = { save: 'Choose where to save the backup', source: 'Choose the backup to restore', restore: 'Choose where to restore the backup' };
  const result = await dialog.showOpenDialog(window, {
    title: titles[purpose] ?? titles.save,
    buttonLabel: 'Choose',
    defaultPath: typeof current === 'string' && path.isAbsolute(current) ? current : undefined,
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

async function hostingContext() {
  const repo = desktop.repository;
  if (!repo) throw new UsageError('Open a repository first.');
  const target = await hostingTarget(repo);
  const access = await auth.githubAccess();
  return { repo, target, access };
}

async function hostingProvider() {
  const { repo, target, access } = await hostingContext();
  if (!target) throw new UsageError('This repository has no remote.');
  if (!target.provider) throw new UsageError(`The remote ${target.remote} is not on GitHub, GitLab or Bitbucket.`);
  if (!target.supported) throw new UsageError(`${target.providerName} is detected, but only GitHub is supported so far.`);
  if (!access.token) throw new UsageError('Link your GitHub account first, in Account Settings.');
  return { repo, target, access, provider: new GitHubProvider({ token: access.token, fetch: access.fetch, owner: target.owner, repo: target.repo }) };
}

async function hostingInfo() {
  const { repo, target, access } = await hostingContext();
  const head = (await repo.git.run(['rev-parse', 'HEAD'])).stdout.trim() || null;
  return { target, linked: Boolean(access.token), login: access.login, head };
}

const HOSTED = {
  pulls: (provider, args) => provider.pulls(args),
  pull: (provider, args) => provider.pull(args),
  createPull: (provider, args) => provider.createPull(args),
  mergePull: (provider, args) => provider.mergePull(args),
  updatePullBase: (provider, args) => provider.updatePullBase(args),
  issues: (provider, args, access) => provider.issues({ state: args.state, assignee: args.mine ? access.login : null }),
  issue: (provider, args) => provider.issue(args),
  createIssue: (provider, args) => provider.createIssue(args),
  comment: (provider, args) => provider.comment(args),
  setIssueState: (provider, args) => provider.setIssueState(args),
  status: (provider, args) => provider.status(args),
  workflowRuns: (provider, args) => provider.workflowRuns(args),
  rerunFailed: (provider, args) => provider.rerunFailed(args),
  releases: (provider) => provider.releases(),
  generateNotes: (provider, args) => provider.generateNotes(args),
  createRelease: (provider, args) => provider.createRelease(args),
};

async function hostingCall(args) {
  const action = HOSTED[args?.action];
  if (!action) throw new UsageError('Unknown GitHub action.');
  const { provider, access } = await hostingProvider();
  return action(provider, args?.args ?? {}, access);
}

async function githubNotifications(args) {
  const access = await auth.githubAccess();
  if (!access.token) throw new UsageError('Link your GitHub account first, in Account Settings.');
  return GitHubProvider.notifications({ token: access.token, fetch: access.fetch, all: args?.all === true });
}

async function githubMarkRead(args) {
  const access = await auth.githubAccess();
  if (!access.token) throw new UsageError('Link your GitHub account first, in Account Settings.');
  return GitHubProvider.markRead({ token: access.token, fetch: access.fetch, id: args?.id });
}

function openGitHubPage(url) {
  if (!isGitHubWebUrl(url)) throw new UsageError('Only github.com pages can be opened.');
  shell.openExternal(url);
  return true;
}

const CLONE_METHODS = {
  'hosting.info': () => hostingInfo(),
  'hosting.call': (args) => hostingCall(args),
  'github.notifications': (args) => githubNotifications(args),
  'github.markRead': (args) => githubMarkRead(args),
  'github.open': (args) => openGitHubPage(args?.url),
  'backup.chooseFolder': (args) => chooseBackupFolder(args?.purpose, args?.current),
  'archive.chooseFile': (args) => chooseArchiveFile(args?.name, args?.extension),
  'clone.defaults': () => ({ parent: defaultCloneParent() }),
  'clone.chooseFolder': (args) => chooseCloneParent(args?.current),
  'worktree.chooseFolder': (args) => chooseWorktreeParent(args?.current),
  'clone.preview': (args) => clonePreview(args?.url),
  'clone.start': (args) => cloneRepository(args),
  'clone.status': () => cloner.status,
  'clone.cancel': () => cloner.cancel(),
  'github.repositories': () => auth.githubRepositories(),
};

const ACCOUNT_METHODS = {
  'auth.lock': () => auth.lock('manual'),
  'account.get': () => auth.account(),
  'account.changePassword': (args) => auth.changePassword({ current: args?.current, next: args?.next }),
  'account.setAutoLock': (args) => auth.setAutoLock({ minutes: args?.minutes }),
  'account.setTouchId': (args) => auth.setTouchId({ enabled: args?.enabled, password: args?.password }),
  'github.setClient': (args) => auth.setGitHubClient({ clientId: args?.clientId }),
  'github.linkStart': () => auth.linkStart(),
  'github.linkWait': () => auth.linkWait(),
  'github.linkCancel': () => auth.linkCancel(),
  'github.openVerification': () => openGitHubVerification(),
  'github.unlink': () => auth.unlink(),
};

let authQueue = Promise.resolve();

function serializedAuth(task) {
  const run = authQueue.then(task, task);
  authQueue = run.catch(() => {});
  return run;
}

function dispatch(method, args) {
  if (Object.hasOwn(PUBLIC_METHODS, method)) return serializedAuth(() => PUBLIC_METHODS[method](args));
  if (!auth.unlocked) {
    const error = new Error('Prism is locked. Sign in first.');
    error.name = 'AuthError';
    throw error;
  }
  if (Object.hasOwn(ACCOUNT_METHODS, method)) return ACCOUNT_METHODS[method](args);
  if (updater && Object.hasOwn(UPDATE_METHODS, method)) return UPDATE_METHODS[method](args);
  if (Object.hasOwn(CLONE_METHODS, method)) return CLONE_METHODS[method](args);
  if (Object.hasOwn(OPERATION_METHODS, method)) return OPERATION_METHODS[method](args);
  if (!Object.hasOwn(APP_METHODS, method)) return desktop.call(method, args);
  const handler = APP_METHODS[method];
  return SHARED_APP_METHODS.has(method) ? desktop.shared(() => handler(args)) : desktop.serialized(() => handler(args));
}

let UPDATE_METHODS = {};

function updateBlocker() {
  const running = desktop?.operations.active().filter((operation) => operation.kind !== 'read') ?? [];
  if (running.length) return `${running[0].label ?? 'An operation'} is still running.`;
  if (cloner?.status.running) return 'A clone is still running.';
  if (workspace?.quitQuestion()) return 'Processes, terminals or tasks that would be stopped are still running.';
  return null;
}

function focusWindow() {
  if (!window || window.isDestroyed()) createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

const OPERATION_EVENT_INTERVAL = 250;

function forwardOperations() {
  const last = new Map();
  const forward = (phase) => (operation) => {
    if (operation.kind === 'read') return;
    const now = Date.now();
    if (phase === 'change' && now - (last.get(operation.id) ?? 0) < OPERATION_EVENT_INTERVAL) return;
    last.set(operation.id, now);
    if (phase === 'finish') last.delete(operation.id);
    if (window && !window.isDestroyed()) window.webContents.send('git-workflow:operation', { phase, operation: operation.toJSON() });
  };
  desktop.operations.on('start', forward('start'));
  desktop.operations.on('change', forward('change'));
  desktop.operations.on('finish', forward('finish'));
}

function isTrustedSender(event) {
  return event.sender === window?.webContents && Boolean(event.senderFrame?.url?.startsWith(`${ORIGIN}/`));
}

function registerIpc() {
  ipcMain.on('git-workflow:terminal-focus', (event, focused) => {
    if (process.platform === 'darwin' || !isTrustedSender(event)) return;
    event.sender.setIgnoreMenuShortcuts(focused === true);
  });
  ipcMain.handle('git-workflow:workspace', (event, request) => {
    if (!isTrustedSender(event)) return { ok: false, error: { message: 'Refused: unexpected sender.' } };
    if (!auth.unlocked) return { ok: false, error: { message: 'Prism is locked. Sign in first.', code: 'auth' } };
    return workspace.handle(request);
  });
  ipcMain.handle('git-workflow:invoke', async (event, method, args) => {
    if (!isTrustedSender(event)) return { ok: false, error: { message: 'Refused: unexpected sender.' } };
    if (typeof method !== 'string') return { ok: false, error: { message: 'Refused: unknown action.' } };
    try {
      return { ok: true, value: await dispatch(method, args) };
    } catch (error) {
      return { ok: false, error: toError(error) };
    }
  });
}

function send(command) {
  if (window && !window.isDestroyed()) window.webContents.send('git-workflow:command', command);
}

function appMenu() {
  return {
    label: 'Prism',
    submenu: [
      { role: 'about', label: 'About Prism' },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide', label: 'Hide Prism' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit', label: 'Quit Prism' },
    ],
  };
}

function buildMenu() {
  const mac = process.platform === 'darwin';
  const template = [
    ...(mac ? [appMenu()] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open Repository…', accelerator: 'CmdOrCtrl+O', click: () => send('open') },
        { label: 'New Repository…', accelerator: 'CmdOrCtrl+Alt+O', click: () => send('init') },
        { label: 'Clone Repository…', accelerator: 'CmdOrCtrl+Shift+O', click: () => send('clone') },
        { label: 'Close Repository', accelerator: 'CmdOrCtrl+Shift+W', click: () => send('close') },
        { type: 'separator' },
        { label: 'Reveal in Finder', accelerator: 'CmdOrCtrl+Shift+R', click: () => send('reveal') },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => send('settings') },
        { label: 'Account Settings…', click: () => send('account') },
        { label: 'Lock', accelerator: 'CmdOrCtrl+L', click: () => auth?.lock('manual') },
        ...(mac ? [] : [{ type: 'separator' }, { role: 'quit', label: process.platform === 'win32' ? 'Exit' : 'Quit' }]),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'Workspace',
      submenu: [
        { label: 'Search…', accelerator: 'CmdOrCtrl+K', click: () => send('quick-open') },
        { label: 'Home', accelerator: 'CmdOrCtrl+Shift+H', click: () => send('home') },
        { type: 'separator' },
        ...[
          ['overview', 'Home'],
          ['projects', 'Projects'],
          ['runs', 'Run Manager'],
          ['terminal', 'Terminal'],
          ['docker', 'Docker'],
          ['environments', 'Environments'],
          ['monitoring', 'Monitoring'],
          ['logs', 'Logs'],
        ].map(([view, label], index) => ({ label, accelerator: `CmdOrCtrl+Alt+${index + 1}`, click: () => send(`view:${view}`) })),
        { type: 'separator' },
        { label: 'Register Project…', click: () => send('register-project') },
        { label: 'New Terminal', accelerator: 'CmdOrCtrl+Shift+T', click: () => send('new-terminal') },
        { label: 'Stop All Processes…', click: () => send('stop-all') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: () => send('toggle-sidebar') },
        { type: 'separator' },
        { label: 'Git Repositories', accelerator: 'CmdOrCtrl+0', click: () => send('repositories') },
        { label: 'Find on This Page…', accelerator: 'CmdOrCtrl+F', click: () => send('find') },
        { label: 'Changes', accelerator: 'CmdOrCtrl+1', click: () => send('view:changes') },
        { label: 'History', accelerator: 'CmdOrCtrl+2', click: () => send('view:history') },
        { label: 'Branches', accelerator: 'CmdOrCtrl+3', click: () => send('view:branches') },
        { label: 'Stashes', accelerator: 'CmdOrCtrl+4', click: () => send('view:stashes') },
        { type: 'separator' },
        { label: 'New Group…', accelerator: 'CmdOrCtrl+Alt+N', click: () => send('new-group') },
        { type: 'separator' },
        { label: 'Refresh', accelerator: 'CmdOrCtrl+R', click: () => send('refresh') },
        { label: 'Activity…', accelerator: 'CmdOrCtrl+Shift+A', click: () => send('activity') },
        { type: 'separator' },
        {
          label: 'Appearance',
          submenu: [
            ['system', 'Match System'],
            ['light', 'Light'],
            ['dark', 'Dark'],
          ].map(([theme, label]) => ({ label, type: 'radio', checked: (appearance?.value ?? 'system') === theme, click: () => appearance?.set(theme) })),
        },
        ...(DEV ? [{ type: 'separator' }, { role: 'toggleDevTools' }] : []),
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Repository',
      submenu: [
        { label: 'Fetch', accelerator: 'CmdOrCtrl+Shift+F', click: () => send('fetch') },
        { label: 'Pull', accelerator: 'CmdOrCtrl+Shift+P', click: () => send('pull') },
        { label: 'Pull from Another Branch…', click: () => send('pull-from') },
        { label: 'Push…', accelerator: 'CmdOrCtrl+P', click: () => send('push') },
        { type: 'separator' },
        { label: 'New Branch…', accelerator: 'CmdOrCtrl+Shift+N', click: () => send('new-branch') },
        { label: 'Stash Changes…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('stash') },
        { type: 'separator' },
        { label: 'Undo Last Commit…', click: () => send('undo-commit') },
        { label: 'Force Push…', click: () => send('force-push') },
        { type: 'separator' },
        { label: 'Tags', click: () => send('tags') },
        { label: 'New Tag…', click: () => send('new-tag') },
        { label: 'Prepare Release…', click: () => send('prepare-release') },
        { label: 'Remotes', click: () => send('remotes') },
        { label: 'Commit Signing…', click: () => send('signing') },
        { type: 'separator' },
        { label: 'Git Settings…', click: () => send('git-config') },
        { label: 'Edit .gitignore…', click: () => send('edit-gitignore') },
        { label: 'Edit .gitattributes…', click: () => send('edit-gitattributes') },
        { label: 'Hooks…', click: () => send('hooks') },
        { label: 'Submodules…', click: () => send('submodules') },
        { label: 'Git LFS…', click: () => send('lfs') },
        { type: 'separator' },
        { label: 'Diagnostics…', click: () => send('diagnostics') },
        { label: 'Back Up or Restore…', click: () => send('backup') },
        { type: 'separator' },
        { label: 'Automation…', click: () => send('automation') },
        { label: 'Export Archive…', click: () => send('archive') },
        { label: 'Reflog…', click: () => send('reflog') },
        { label: 'Recovery Center…', click: () => send('recovery') },
        { label: 'Snapshots of Uncommitted Work…', click: () => send('snapshots') },
        { label: 'Clean Untracked Files…', click: () => send('clean') },
        { label: 'Worktrees…', click: () => send('worktrees') },
        { label: 'Bisect…', click: () => send('bisect') },
        { label: 'Compare…', click: () => send('compare') },
        { type: 'separator' },
        { label: 'Remove from Prism…', click: () => send('remove-repository') },
      ],
    },
    {
      label: 'GitHub',
      submenu: [
        { label: 'Pull Requests…', click: () => send('github-pulls') },
        { label: 'Issues…', click: () => send('github-issues') },
        { label: 'CI Status…', click: () => send('github-ci') },
        { label: 'Releases…', click: () => send('github-releases') },
        { type: 'separator' },
        { label: 'Notifications…', click: () => send('github-notifications') },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Check for Updates…', click: () => send('check-updates') },
        {
          label: 'Check for Updates Automatically',
          type: 'checkbox',
          checked: updater?.automatic ?? true,
          click: (item) => {
            UPDATE_METHODS['updates.setAutomatic']?.({ on: item.checked });
            send('updates-changed');
          },
        },
        { type: 'separator' },
        { label: 'Prism Releases', click: () => shell.openExternal('https://github.com/Smart-Git-Workflow/git-workflow-releases/releases') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function lockDown(contents) {
  contents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${ORIGIN}/`)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

function createWindow() {
  const state = loadWindowState();
  window = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 980,
    minHeight: 620,
    show: false,
    title: 'Prism',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 20, y: 20 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0b0c10' : '#e9ebf0',
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: !SMOKE && !DATA_DIR,
      devTools: DEV,
    },
  });
  lockDown(window.webContents);
  const showWindow = () => {
    if (SMOKE || !window || window.isDestroyed() || window.isVisible()) return;
    if (DATA_DIR) window.showInactive();
    else window.show();
    if (state.maximized) window.maximize();
  };
  window.once('ready-to-show', showWindow);
  window.webContents.once('did-finish-load', () => {
    setTimeout(showWindow, 250).unref?.();
  });
  for (const event of ['resize', 'move', 'close']) window.on(event, saveWindowState);
  window.on('focus', () => updater?.wake());
  window.on('closed', () => {
    window = null;
  });
  window.loadURL(`${ORIGIN}/index.html`);
}

async function smokeWorkspace({ wait, shot, errors }) {
  const { router } = workspace.workspace ?? {};
  if (!router) return errors.push('the developer workspace did not start');
  const check = (name, ok) => {
    console.log(`smoke: workspace ${name} -> ${ok ? 'ok' : 'FAILED'}`);
    if (!ok) errors.push(`workspace: ${name}`);
  };
  const waitFor = async (probe) => {
    for (let count = 0; count < 100; count += 1) {
      if (await probe()) return true;
      await wait(100);
    }
    return false;
  };
  const dir = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-smoke-project-'));
  writeFileSync(path.join(dir, 'package.json'), '{"name":"smoke-project"}');
  const project = await router.invoke('projects.register', { path: dir });
  const [executable, args] = process.platform === 'win32' ? ['ping.exe', ['-n', '60', '127.0.0.1']] : ['/bin/sleep', ['60']];
  const configuration = await router.invoke('configurations.create', { projectId: project.id, configuration: { name: 'smoke service', type: 'service', executable, arguments: args } });
  const started = await router.invoke('executions.start', { configurationId: configuration.id });
  const stateNow = async () => (await router.invoke('executions.get', { id: started.id })).state;
  check('process', await waitFor(async () => (await stateNow()) === 'running'));
  send('view:runs');
  await wait(900);
  await shot('workspace-runs');
  await router.invoke('executions.stop', { id: started.id });
  check('stop', await waitFor(async () => (await stateNow()) === 'stopped'));
  send('new-terminal');
  const screen = () => window.webContents.executeJavaScript("document.querySelector('.xterm-rows')?.innerText ?? ''");
  check('terminal', await waitFor(async () => (await screen()).trim().length > 0));
  const [terminal] = await router.invoke('terminals.list', {});
  if (terminal) await router.invoke('terminals.write', { id: terminal.id, data: 'echo smoke-$((40+2))\r' });
  if (process.platform !== 'win32') check('terminal output', await waitFor(async () => (await screen()).includes('smoke-42')));
  await shot('workspace-terminal');
  if (terminal) await router.invoke('terminals.close', { id: terminal.id });
  for (const view of ['overview', 'projects', 'docker', 'environments', 'monitoring', 'logs', 'settings']) {
    send(`view:${view}`);
    await wait(700);
    check(`view ${view}`, await window.webContents.executeJavaScript(`Boolean(document.querySelector('.ws-${view}')?.childElementCount)`));
    await shot(`workspace-${view}`);
  }
  rmSync(dir, { recursive: true, force: true });
  return undefined;
}

async function runSmoke() {
  const errors = [];
  window.webContents.on('console-message', (details) => {
    if (details.level === 'error') errors.push(details.message);
  });
  const ready = new Promise((resolve) => ipcMain.once('git-workflow:ready', resolve));
  const timeout = setTimeout(() => {
    process.stdout.write('smoke: renderer did not become ready\n');
    app.exit(1);
  }, 60000);
  await ready;
  clearTimeout(timeout);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const title = () => window.webContents.executeJavaScript("(document.getElementById('auth').hidden ? document.getElementById('view-title') : document.querySelector('#auth h1'))?.textContent ?? ''");
  const shot = async (name) => {
    process.stdout.write(`smoke: ${name} -> ${await title()}\n`);
    if (SHOTS) writeFileSync(path.join(SHOTS, `${name}.png`), (await window.webContents.capturePage()).toPNG());
  };
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  await wait(800);
  await shot('auth-setup');
  const password = randomBytes(18).toString('base64url');
  await auth.setup({ username: 'smoke', password });
  send('unlocked');
  await wait(1500);
  send('home');
  await wait(2500);
  await shot('home');
  send('view:history');
  await wait(1500);
  await window.webContents.executeJavaScript("document.querySelectorAll('.commit-row')[3]?.click()");
  await wait(1200);
  await window.webContents.executeJavaScript("[...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Edit history from here…')?.click()");
  await wait(1800);
  const rewriteRows = await window.webContents.executeJavaScript("document.querySelectorAll('.dialog .rewrite-row').length");
  if (rewriteRows > 1) {
    await window.webContents.executeJavaScript("(() => { const rows = [...document.querySelectorAll('.dialog .rewrite-row')]; const select = rows.at(-1).querySelector('select'); select.value = 'squash'; select.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await wait(500);
  }
  await shot('rewrite-editor');
  const rewriteSummary = await window.webContents.executeJavaScript("document.querySelector('.dialog .rewrite-summary')?.textContent.slice(0, 160) ?? 'NO EDITOR'");
  await window.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await wait(600);
  console.log(`smoke: rewrite -> ${rewriteRows} commits listed; ${rewriteSummary}`);
  const press = (label) => window.webContents.executeJavaScript(`[...document.querySelectorAll('.commit-actions button, .dialog button')].find((node) => node.textContent.trim() === ${JSON.stringify(label)})?.click()`);
  const escape = () => window.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await window.webContents.executeJavaScript("document.querySelectorAll('.commit-row')[1]?.click()");
  await wait(1200);
  await press('File history');
  await wait(1800);
  await shot('file-history');
  const fileRows = await window.webContents.executeJavaScript("document.querySelectorAll('.dialog .inspect-row').length");
  await escape();
  await wait(500);
  await press('Blame this file');
  await wait(1800);
  await window.webContents.executeJavaScript("document.querySelector('.dialog .blame-who')?.click()");
  await wait(400);
  await shot('blame');
  const blameLines = await window.webContents.executeJavaScript("document.querySelectorAll('.dialog .blame-row').length");
  await escape();
  await wait(500);
  send('compare');
  await wait(1000);
  await window.webContents.executeJavaScript("(() => { const inputs = document.querySelectorAll('.dialog .compare-form input'); inputs[0].value = 'HEAD~3'; inputs[1].value = 'HEAD'; [...document.querySelectorAll('.dialog .compare-form button')].find((node) => node.textContent.trim() === 'Compare').click(); })()");
  await wait(1800);
  await shot('compare');
  const compareText = await window.webContents.executeJavaScript("document.querySelector('.dialog .compare-summary')?.textContent.slice(0, 140) ?? 'NO COMPARE'");
  await escape();
  await wait(500);
  console.log(`smoke: inspect -> ${fileRows} file commits; ${blameLines} blame lines; ${compareText}`);
  send('bisect');
  await wait(1500);
  await shot('bisect-open');
  const bisectStart = await window.webContents.executeJavaScript("({ text: document.querySelector('.dialog .bisect')?.textContent.slice(0, 80) ?? '', running: Boolean(document.querySelector('.dialog .bisect-commit')) })");
  let bisectNote = 'start form shown';
  if (bisectStart.running) {
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.dialog .bisect-actions button')].find((node) => node.textContent.trim() === 'Good')?.click()");
    await wait(2500);
    await shot('bisect-marked');
    bisectNote = await window.webContents.executeJavaScript("document.querySelector('.dialog .bisect')?.textContent.slice(0, 120) ?? ''");
  } else {
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.dialog .bisect-actions button')].find((node) => node.textContent.trim() === 'Start bisect')?.click()");
    await wait(2000);
    await shot('bisect-refused');
    bisectNote = await window.webContents.executeJavaScript("[...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' | ').slice(0, 160)");
    if (desktop.repository?.bisect.active()) {
      await window.webContents.executeJavaScript("[...document.querySelectorAll('.dialog button')].find((node) => node.textContent.trim() === 'End bisect')?.click()");
      await wait(2000);
      bisectNote = `started and ended again (${desktop.repository.bisect.active() ? 'STILL RUNNING' : 'back on the branch'})`;
    }
  }
  await window.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await wait(600);
  console.log(`smoke: bisect -> ${bisectStart.running ? 'running' : 'idle'}; ${bisectNote}`);
  const remoteDir = (await desktop.repository?.git.run(['remote', 'get-url', 'origin']))?.stdout.trim();
  const pushedByOthers = `feature/pushed-by-teammate-${Date.now().toString(36)}`;
  if (remoteDir && path.isAbsolute(remoteDir)) await desktop.repository.git.at(remoteDir).run(['branch', pushedByOthers, 'main']);
  const firstGroup = desktop.groupsSummary().groups[0]?.name;
  for (const view of ['changes', 'history', 'branches', 'stashes', ...(firstGroup ? [`group:${firstGroup}`] : [])]) {
    send(view.startsWith('group:') ? view : `view:${view}`);
    await wait(1200);
    await shot(view.startsWith('group:') ? 'group' : view);
  }
  send('view:changes');
  await wait(1200);
  await window.webContents.executeJavaScript("[...document.querySelectorAll('.changes-section .file-row')].find((row) => row.textContent.includes('.map'))?.click()");
  await wait(1200);
  await shot('changes-diff');
  if (remoteDir && path.isAbsolute(remoteDir)) {
    send('view:branches');
    await wait(1500);
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.fetch-line button')].find((node) => node.textContent.includes('Fetch now'))?.click()");
    await wait(3000);
    await window.webContents.executeJavaScript("document.querySelectorAll('.graph-canvas')[1]?.scrollIntoView({ block: 'center' })");
    await wait(300);
    await shot('branches-new');
    const seen = (await desktop.repository.branches.list()).remote.some((branch) => branch.name === `origin/${pushedByOthers}`);
    console.log(`smoke: auto-fetch -> ${seen ? 'new remote branch appeared' : 'new remote branch NOT seen'}`);
    await desktop.repository.git.at(remoteDir).run(['branch', '-D', pushedByOthers]);
  }
  if (desktop.repository) {
    const repo = desktop.repository;
    const note = path.join(repo.root, 'frontend', 'smoke-note.js');
    send('view:changes');
    await wait(1200);
    await shot('commit-empty');
    mkdirSync(path.dirname(note), { recursive: true });
    writeFileSync(note, 'export const note = 1;\n');
    await repo.git.run(['add', '--', 'frontend/smoke-note.js']);
    send('refresh');
    await wait(1500);
    await window.webContents.executeJavaScript(`(() => { const input = document.querySelector('.summary-input'); input.value = 'Added the smoke note.'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.details-toggle')?.click(); })()`);
    await wait(500);
    await shot('commit-filled');
    await window.webContents.executeJavaScript("document.querySelector('.type-picker')?.click()");
    await wait(500);
    await shot('commit-types');
    await window.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await repo.git.run(['rm', '-q', '--cached', '--', 'frontend/smoke-note.js']);
    rmSync(note, { force: true });
    send('refresh');
    await wait(800);
  }
  if (desktop.repository) {
    const repo = desktop.repository;
    const before = await repo.currentBranch();
    send('view:branches');
    await wait(1500);
    await window.webContents.executeJavaScript("(() => { const node = document.querySelectorAll('.graph-canvas')[1]?.querySelector('[data-branch=\"origin/develop\"]'); node?.scrollIntoView({ block: 'center' }); node?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); })()");
    await wait(500);
    await shot('branch-menu');
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.graph-menu .popover-item')].find((node) => node.textContent.includes('New branch'))?.click()");
    await wait(600);
    await window.webContents.executeJavaScript("(() => { const input = document.querySelector('.dialog input[placeholder=\"feature/my-change\"]'); input.value = 'feature/from-develop'; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await wait(300);
    await shot('branch-new-dialog');
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.dialog button')].find((node) => node.textContent.trim() === 'Create branch')?.click()");
    await wait(1800);
    await shot('branch-created');
    const now = await repo.currentBranch();
    console.log(`smoke: new branch -> ${now === 'feature/from-develop' ? 'created from origin/develop and switched' : `NOT switched (${now})`}`);
    await repo.git.run(['switch', '-q', before]);
    await repo.git.run(['branch', '-D', 'feature/from-develop']);
    send('refresh');
    await wait(800);
  }
  if (desktop.repository) {
    const repo = desktop.repository;
    const js = (code) => window.webContents.executeJavaScript(code);
    const clickText = (selector, text) => js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.textContent.trim().startsWith(${JSON.stringify(text)}))?.click()`);
    send('view:history');
    await wait(1500);
    await shot('history-actions');
    await js("(() => { const select = document.querySelector('.history-ref'); const option = [...select.options].find((entry) => entry.value === 'develop'); if (option) { select.value = 'develop'; select.dispatchEvent(new Event('change', { bubbles: true })); } })()");
    await wait(1500);
    await shot('history-other-branch');
    await js("document.querySelector('.history-ref').value = ''; document.querySelector('.history-ref').dispatchEvent(new Event('change', { bubbles: true }))");
    await wait(1000);
    send('tags');
    await wait(1200);
    await shot('tags-page');
    console.log(`smoke: tags page -> ${(await js("Boolean(document.querySelector('.tags-page .page-head'))")) ? 'ok' : 'FAILED'}`);
    send('new-tag');
    await wait(800);
    await js("(() => { const input = document.querySelector('.dialog input[placeholder=\"v1.2.0\"]'); input.value = 'v9.9.9-smoke'; input.dispatchEvent(new Event('input', { bubbles: true })); const push = [...document.querySelectorAll('.dialog input[type=checkbox]')][0]; if (push) push.checked = false; })()");
    await clickText('.dialog button', 'Create tag');
    await wait(1500);
    const tagged = (await repo.tags.list()).some((tag) => tag.name === 'v9.9.9-smoke');
    console.log(`smoke: tag -> ${tagged ? 'created from the dialog' : 'NOT created'}`);
    if (tagged) await repo.tags.delete('v9.9.9-smoke');
    send('remotes');
    await wait(1200);
    await shot('remotes-page');
    console.log(`smoke: remotes page -> ${(await js("Boolean(document.querySelector('.remotes-page .page-head'))")) ? 'ok' : 'FAILED'}`);
    send('reflog');
    await wait(1500);
    await shot('reflog-dialog');
    const reflogRows = await js("document.querySelectorAll('.reflog-row').length");
    await js("[...document.querySelectorAll('.reflog-row')][1]?.querySelector('button.btn.small:not(.ghost)')?.click()");
    await wait(800);
    const recoverySource = await js("document.querySelector('.source-item.active')?.textContent ?? ''");
    const recoveryName = await js("document.querySelector('.dialog input[placeholder=\"feature/my-change\"]')?.value ?? ''");
    await shot('reflog-recovery');
    console.log(`smoke: reflog -> ${reflogRows > 1 && recoveryName.startsWith('recovery/') && recoveryName.endsWith(recoverySource.trim().slice(0, 7)) ? `${reflogRows} entries, recovery branch starts at the entry` : `NOT as expected (${reflogRows} rows, ${recoveryName}, ${recoverySource})`}`);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    await js("[...document.querySelectorAll('.reflog-row')].at(-1)?.querySelector('button.danger')?.click()");
    await wait(1200);
    await shot('reflog-reset');
    const resetDialog = await js("[...document.querySelectorAll('.dialog h2')].map((node) => node.textContent).join(' | ')");
    console.log(`smoke: reflog reset -> ${/Reset .* to [0-9a-f]{7}\?/.test(resetDialog) ? 'preview shown' : resetDialog.includes('already points') ? 'already there' : `NOT shown (${resetDialog})`}`);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    send('clean');
    await wait(1500);
    await js("[...document.querySelectorAll('.clean-row button')].find((node) => node.textContent.includes('Show files'))?.click()");
    await wait(800);
    await js("document.querySelector('.clean-include input')?.click()");
    await wait(500);
    await shot('clean-dialog');
    const cleanState = await js("({ rows: document.querySelectorAll('.clean-row').length, locked: document.querySelectorAll('.clean-row.locked').length, files: document.querySelectorAll('.clean-file').length, title: document.querySelector('.dialog h2')?.textContent ?? '' })");
    console.log(`smoke: clean -> ${cleanState.title === 'Clean untracked files' ? `${cleanState.rows} items, ${cleanState.locked} left alone, ${cleanState.files} files listed in a folder` : cleanState.title || 'NOT shown'}`);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    send('view:changes');
    await wait(1500);
    await js("[...document.querySelectorAll('.changes-left .file-row')].find((node) => node.textContent.includes('logo.png'))?.click()");
    await wait(1500);
    await shot('diff-image');
    const imageState = await js("({ images: document.querySelectorAll('.diff-image img').length, note: document.querySelector('.diff-binary .diff-note')?.textContent ?? '' })");
    await js("[...document.querySelectorAll('.changes-left .file-row')].find((node) => node.textContent.includes('app.js'))?.click()");
    await wait(1200);
    await js("[...document.querySelectorAll('.diff-toolbar button')].find((node) => node.textContent === 'Side by side')?.click()");
    await wait(600);
    await shot('diff-split');
    const splitState = await js("({ rows: document.querySelectorAll('.diff-split-row').length, words: document.querySelectorAll('.diff .word').length })");
    await js("[...document.querySelectorAll('.diff-toolbar button')].find((node) => node.textContent === 'Unified')?.click()");
    await wait(300);
    console.log(`smoke: diff -> image: ${imageState.images} preview(s), ${imageState.note || 'no note'}; side by side: ${splitState.rows} rows, ${splitState.words} word highlights`);
    await js("[...document.querySelectorAll('.changes-left .file-row')].find((node) => node.dataset.key === 'worktree::frontend/app.js')?.click()");
    await wait(1200);
    await js("document.querySelector('.diff-line.add.pickable')?.click()");
    await wait(300);
    await shot('pick-line');
    const pickTray = await js("document.querySelector('.diff-pick-bar')?.textContent ?? ''");
    await js("[...document.querySelectorAll('.diff-pick-bar button')].find((node) => node.textContent === 'Stage lines')?.click()");
    await wait(2000);
    const stagedPart = await js("Boolean(document.querySelector('.changes-left .file-row[data-key=\"staged::frontend/app.js\"]')) && Boolean(document.querySelector('.changes-left .file-row[data-key=\"worktree::frontend/app.js\"]'))");
    await js("document.querySelector('.changes-left .file-row[data-key=\"staged::frontend/app.js\"]')?.click()");
    await wait(1200);
    await js("[...document.querySelectorAll('.hunk-action')].find((node) => node.textContent === 'Unstage hunk')?.click()");
    await wait(2000);
    const unstagedAgain = await js("!document.querySelector('.changes-left .file-row[data-key=\"staged::frontend/app.js\"]')");
    console.log(`smoke: partial -> tray "${pickTray.slice(0, 40)}", staged one line: ${stagedPart}, unstaged hunk: ${unstagedAgain}`);
    send('worktrees');
    await wait(1500);
    await shot('worktrees-dialog');
    const worktreeRows = await js("document.querySelectorAll('.worktree-row').length");
    await js("document.querySelector('.worktree-row button.danger')?.click()");
    await wait(1500);
    await shot('worktree-remove');
    const removeState = await js("({ title: [...document.querySelectorAll('.dialog h2')].at(-1)?.textContent ?? '', methods: [...document.querySelectorAll('input[name=\"worktree-remove\"]')].length, changes: document.querySelectorAll('.worktree-changes .file-row').length })");
    console.log(`smoke: worktrees -> ${worktreeRows} listed; remove ${removeState.title.startsWith('Remove the worktree') ? `previewed with ${removeState.changes} changes and ${removeState.methods} ways to remove` : `NOT shown (${removeState.title})`}`);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    await js("[...document.querySelectorAll('.dialog-foot button')].find((node) => node.textContent.startsWith('New worktree'))?.click()");
    await wait(1200);
    await shot('worktree-new');
    const newState = await js("({ title: [...document.querySelectorAll('.dialog h2')].at(-1)?.textContent ?? '', where: document.querySelector('.dialog .field-note.mono')?.textContent ?? '' })");
    console.log(`smoke: new worktree -> ${newState.title === 'New worktree' ? newState.where : `NOT shown (${newState.title})`}`);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    send('view:history');
    await wait(1500);
    await js("[...document.querySelectorAll('.commit-actions button')].find((node) => node.textContent.startsWith('Restore'))?.click()");
    await wait(1800);
    await shot('restore-dialog');
    const restoreState = await js("({ rows: document.querySelectorAll('.restore-row').length, tags: [...document.querySelectorAll('.restore-row .tag')].map((node) => node.textContent), title: document.querySelector('.dialog h2')?.textContent ?? '' })");
    console.log(`smoke: restore -> ${restoreState.title.startsWith('Restore files from') ? `${restoreState.rows} files, ${restoreState.tags.join(', ')}` : restoreState.title || 'NOT shown'}`);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
    send('view:changes');
    await wait(1200);
    await js("document.querySelector('.amend-check input')?.click()");
    await wait(1500);
    await shot('commit-amend');
    await js("document.querySelector('.amend-check input')?.click()");
    await wait(1000);
    send('view:branches');
    await wait(1500);
    await js("(() => { const node = document.querySelector('.graph-canvas [data-branch=\"develop\"]'); node?.scrollIntoView({ block: 'center' }); node?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); })()");
    await wait(500);
    await shot('branch-menu-merge');
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  }
  const lineage = desktop.repository ? await desktop.repository.lineage.describe() : null;
  const branch = lineage?.nodes.toSorted((x, y) => y.aheadOfParent - x.aheadOfParent)[0]?.name;
  if (branch) {
    send(`branch:${branch}`);
    await wait(1800);
    await shot('branch-details');
    await window.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
  }
  const remoteBranch = lineage?.remoteNodes.toSorted((x, y) => y.aheadOfParent - x.aheadOfParent)[0]?.name;
  if (remoteBranch) {
    send(`branch:${remoteBranch}`);
    await wait(1800);
    await shot('remote-details');
    await window.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await wait(300);
  }
  await window.webContents.executeJavaScript("document.querySelectorAll('.graph-canvas')[1]?.scrollIntoView({ block: 'start' })");
  await wait(300);
  await shot('remote-tree');
  const cloneSource = (await desktop.repository?.git.run(['remote', 'get-url', 'origin']))?.stdout.trim();
  if (cloneSource) {
    send('clone');
    await wait(1500);
    await window.webContents.executeJavaScript(`(() => { const input = document.querySelector('.dialog.clone input[type=text]'); input.value = ${JSON.stringify(cloneSource)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await wait(1200);
    await shot('clone');
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.dialog.clone .dialog-foot button')].find((node) => node.textContent === 'Clone')?.click()");
    await wait(4000);
    await shot('cloned');
    const opened = desktop.repository?.root ?? '';
    console.log(`smoke: cloned -> ${opened.includes('git-workflow-smoke-clone-') ? 'opened the clone' : `NOT opened (${opened})`}`);
  }
  if (desktop.repository && desktop.repository.root.includes('git-workflow-smoke-clone-')) {
    const repo = desktop.repository;
    const id = ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid'];
    const file = path.join(repo.root, 'frontend', 'theme.js');
    mkdirSync(path.dirname(file), { recursive: true });
    const base = ['export const theme = {', "  name: 'Shop',", '  spacing: 8,', '  radius: 4,', '  font: 14,', '  shadow: true,', '  density: 1,', '  motion: true,', "  color: 'blue',", '};', ''].join('\n');
    writeFileSync(file, base);
    await repo.git.run(['add', '--', 'frontend/theme.js']);
    await repo.git.run([...id, 'commit', '-q', '-m', 'feat(frontend): add the theme']);
    await repo.git.run(['switch', '-q', '-c', 'incoming-theme']);
    writeFileSync(file, base.replace("name: 'Shop'", "name: 'Store'").replace("color: 'blue'", "color: 'green',\n  accent: 'teal'"));
    await repo.git.run([...id, 'commit', '-q', '-am', 'feat(frontend): green store theme']);
    await repo.git.run(['switch', '-q', 'main']);
    writeFileSync(file, base.replace("name: 'Shop'", "name: 'Market'").replace('radius: 4', 'radius: 6').replace("color: 'blue'", "color: 'red'"));
    await repo.git.run([...id, 'commit', '-q', '-am', 'feat(frontend): red market theme']);
    await repo.git.run([...id, 'merge', '--no-edit', 'incoming-theme']);
    send('refresh');
    await wait(1500);
    send('view:changes');
    await wait(1200);
    await shot('conflict-banner');
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.file-row')].find((row) => row.textContent.includes('theme.js'))?.click()");
    await wait(1500);
    await shot('conflict-dialog');
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.merge-pending-actions button')].find((node) => node.textContent === 'Both · yours first')?.click()");
    await wait(600);
    await shot('conflict-partial');
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.merge-pending-actions button')].find((node) => node.textContent === 'Incoming')?.click()");
    await wait(400);
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.dialog-foot button')].find((node) => node.textContent === 'Mark as resolved')?.click()");
    await wait(1500);
    await shot('conflict-resolved');
    const merged = readFileSync(file, 'utf8');
    console.log(`smoke: conflict -> ${merged.includes("name: 'Market',\n  name: 'Store'") && merged.includes("accent: 'teal'") && merged.includes('radius: 6') ? 'resolved as chosen' : `unexpected result:\n${merged}`}`);
    await window.webContents.executeJavaScript("[...document.querySelectorAll('.banner button')].find((node) => node.textContent.startsWith('Continue'))?.click()");
    await wait(1500);
    const parents = (await repo.git.run(['log', '-1', '--format=%p'])).stdout.trim().split(' ').length;
    console.log(`smoke: continue -> ${parents === 2 && !repo.operationInProgress() ? 'merge committed' : `not finished (${repo.operationInProgress()})`}`);
  }
  send('view:changes');
  await wait(1000);
  send('remove-repository');
  await wait(800);
  await shot('remove');
  await window.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await wait(300);
  await smokeWorkspace({ wait, shot, errors });
  send('account');
  await wait(800);
  await shot('account');
  auth.lock('manual');
  await wait(800);
  await shot('auth-locked');
  const refused = await window.webContents.executeJavaScript("window.gitWorkflow.invoke('state')");
  process.stdout.write(`smoke: locked state call -> ${refused.ok ? 'ALLOWED' : 'refused'}\n`);
  if (refused.ok) errors.push('a repository call succeeded while locked');
  process.stdout.write(`smoke: ok, ${errors.length} renderer error(s)\n${errors.join('\n')}\n`);
  app.exit(errors.length ? 1 : 0);
}

const isFirstInstance = app.requestSingleInstanceLock();
if (!isFirstInstance) {
  process.stdout.write('Prism is already open.\n');
  app.exit(0);
}

if (isFirstInstance) void app.whenReady().then(async () => {
  appearance = new Appearance({ dir: app.getPath('userData'), theme: nativeTheme });
  appearance.apply(THEME);
  appearance.onChange(() => {
    buildMenu();
    window?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#0b0c10' : '#e9ebf0');
    send('appearance-changed');
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  protocol.handle('app', serveRenderer);
  desktop = new DesktopSession({ env: process.env, dataDir: app.getPath('userData'), trash: (file) => shell.trashItem(file) });
  cloner = new RepositoryCloner({ env: process.env });
  auth = new AuthController({
    dataDir: app.getPath('userData'),
    env: process.env,
    safeStorage,
    systemPreferences,
    powerMonitor,
    fetch: (url, init) => net.fetch(url, init),
    onLock: (reason) => {
      cloner?.cancel();
      workspace?.lock();
      send(`locked:${reason}`);
    },
  });
  updater = new Updater({
    fetch: (url, init) => net.fetch(url, init),
    dataDir: app.getPath('userData'),
    send,
    focus: focusWindow,
    busyReason: updateBlocker,
    onQuit: () => quitGuard.skipQuestion(),
    onChange: () => buildMenu(),
  });
  UPDATE_METHODS = updater.methods();
  workspace = new WorkspaceBridge({
    dataDir: app.getPath('userData'),
    env: WORKSPACE_ENV,
    safeStorage,
    dialog,
    shell,
    Notification,
    downloads: () => app.getPath('downloads'),
    getWindow: () => window,
    isUnlocked: () => Boolean(auth?.unlocked),
    gitOverview: (dir) => desktop.inspectFolder(dir),
    focus: focusWindow,
    send,
  });
  quitGuard = new QuitGuard({
    workspace,
    ask: askToQuit,
    onStopping: () => send('quitting'),
    onKeepOpen: focusWindow,
    quit: () => app.quit(),
    log: (text) => process.stderr.write(`${text}\n`),
  });
  const workspaceStarted = workspace.start();
  powerMonitor.on('shutdown', () => quitGuard.systemShutdown());
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => {
      quitGuard.skipQuestion();
      app.quit();
    });
  }
  const initial = SMOKE ?? OPEN;
  if (initial) await desktop.open(path.resolve(initial)).catch(() => null);
  await workspaceStarted;
  registerIpc();
  forwardOperations();
  buildMenu();
  createWindow();
  if (SMOKE) {
    window.setSize(1360, 860);
    window.showInactive();
    runSmoke().catch((error) => {
      process.stdout.write(`smoke: FAILED ${error.stack}\n`);
      app.exit(1);
    });
  } else {
    updater.start();
    powerMonitor.on('resume', () => updater?.wake());
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('web-contents-created', (_event, contents) => lockDown(contents));

async function askToQuit(detail, signal) {
  const options = { type: 'question', message: 'Quit Prism?', detail, buttons: ['Quit', 'Cancel'], defaultId: 0, cancelId: 1, signal };
  const { response } = await (window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
  return response === 0;
}

app.on('second-instance', (_event, argv, directory) => {
  if (!window) return;
  focusWindow();
  const requested = argv.find((arg) => arg.startsWith('--repo='))?.slice('--repo='.length);
  if (!requested) return;
  const target = path.resolve(directory, requested);
  if (auth?.unlocked) send(`open-path:${target}`);
  else void desktop.open(target).catch((error) => process.stderr.write(`${error.message}\n`));
});

app.on('before-quit', (event) => {
  if (quitGuard && !quitGuard.allows()) {
    event.preventDefault();
    return;
  }
  updater?.stop();
  cloner?.cancel();
  desktop?.operations.cancelAll();
  auth?.shutdown();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
