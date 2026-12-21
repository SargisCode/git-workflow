import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describeError, WorkspaceError } from '../src/workspace/core/errors.js';
import { DeveloperWorkspace } from '../src/workspace/index.js';
import { createCipher } from './secret-cipher.js';

const EVENT_BATCH_MS = 40;
const DIALOGS = {
  register: { title: 'Choose a project folder', buttonLabel: 'Choose' },
  relocate: { title: 'Choose the project’s new location', buttonLabel: 'Use This Folder' },
  directory: { title: 'Choose a folder', buttonLabel: 'Choose' },
};

async function optional(load) {
  try {
    return { module: await load(), error: null };
  } catch (error) {
    return { module: null, error };
  }
}

export class WorkspaceBridge {
  #options;
  #workspace = null;
  #problem = null;
  #events = [];
  #timer = null;
  #closing = null;

  constructor(options) {
    this.#options = options;
  }

  get workspace() {
    return this.#workspace;
  }

  async start() {
    const { dataDir, env, safeStorage } = this.#options;
    try {
      const yaml = (await import('yaml')).default;
      const terminal = await optional(async () => (await import('node-pty')).default);
      if (terminal.error) process.stderr.write(`Terminals are not available: ${terminal.error.message}\n`);
      this.#workspace = new DeveloperWorkspace({ dataDir, env, yaml, pty: terminal.module, cipher: createCipher(safeStorage), host: this.#host(), onError: (error) => process.stderr.write(`workspace event: ${error.stack}\n`) });
      this.#workspace.events.subscribe('*', (event) => this.#queue(event));
      this.#workspace.terminals.onOutput((message) => this.#send('git-workflow:terminal-data', message));
      this.#workspace.logCenter.onLines((batch) => this.#send('git-workflow:log-lines', batch));
      await this.#workspace.start();
    } catch (error) {
      this.#problem = describeError(error);
      process.stderr.write(`The developer workspace could not be opened: ${error.stack}\n`);
    }
  }

  async handle(request) {
    try {
      if (!this.#workspace) throw new WorkspaceError('workspace-unavailable', this.#problem?.message ?? 'The workspace is still starting.', { category: 'internal', hint: this.#problem?.hint ?? null, diagnostics: this.#problem?.diagnostics ?? null });
      const { router } = this.#workspace;
      const { type, operation, args, token } = request ?? {};
      if (type === 'prepare') return { ok: true, value: await router.prepare(operation, args) };
      if (type === 'invoke') return { ok: true, value: await router.invoke(operation, args, token ?? null) };
      throw new WorkspaceError('invalid-request', 'Refused: unknown request.', { category: 'validation' });
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  }

  lock() {
    this.#events = [];
    this.#workspace?.logCenter.unfollowAll();
    this.#workspace?.terminals.detachAll();
    this.#workspace?.router.clear();
  }

  quitQuestion() {
    if (!this.#workspace || this.#closing) return null;
    const { processes, terminals, jobs, settings } = this.#workspace;
    if (!settings.get('general').confirmQuit) return null;
    const { stops, keeps } = processes.quitPlan();
    const busy = terminals.listSessions().filter((session) => session.status === 'active' && session.busy && !session.executionId);
    const running = jobs.list().filter((job) => job.state === 'running');
    if (!stops.length && !busy.length && !running.length) return null;
    return [
      stops.length ? `These processes are stopped: ${stops.join(', ')}.` : null,
      busy.length ? `Programs are still running in these terminals and are ended: ${busy.map((session) => `${session.name} (${session.foreground})`).join(', ')}.` : null,
      running.length ? `These tasks are cancelled: ${running.map((job) => job.label).join(', ')}.` : null,
      keeps.length ? `These keep running in the background: ${keeps.join(', ')}.` : null,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  get isIdle() {
    return !this.#workspace || (!this.#closing && this.#workspace.isIdle);
  }

  shutdownNow() {
    if (this.#closing) return;
    this.#closing = Promise.resolve(null);
    clearTimeout(this.#timer);
    this.#workspace?.shutdownNow();
  }

  shutdown() {
    this.#closing ??= this.#workspace ? this.#workspace.shutdown() : Promise.resolve(null);
    return this.#closing;
  }

  #host() {
    const { dialog, shell, downloads, getWindow, gitOverview } = this.#options;
    return {
      chooseDirectory: async ({ purpose, current }) => {
        const result = await dialog.showOpenDialog(getWindow(), { ...DIALOGS[purpose], defaultPath: current && path.isAbsolute(current) ? current : undefined, properties: ['openDirectory', 'createDirectory'] });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      saveFile: async ({ name, text }) => {
        const result = await dialog.showSaveDialog(getWindow(), { title: 'Export log', buttonLabel: 'Export', defaultPath: path.join(downloads(), name) });
        if (result.canceled || !result.filePath) return null;
        await writeFile(result.filePath, text);
        return { path: result.filePath };
      },
      gitOverview: async (dir) => {
        const overview = await gitOverview(dir);
        return overview && !overview.error && !overview.missing ? overview : null;
      },
      reveal: (dir) => {
        shell.showItemInFolder(dir);
        return true;
      },
      notify: (notification) => this.#notify(notification),
    };
  }

  #notify(notification) {
    const { Notification, getWindow, isUnlocked, focus, send } = this.#options;
    if (!isUnlocked() || getWindow()?.isFocused() || !Notification.isSupported()) return;
    const toast = new Notification({ title: notification.title, body: notification.message, silent: notification.severity !== 'error' });
    toast.on('click', () => {
      focus();
      send(`workspace:notification:${notification.id}`);
    });
    toast.show();
  }

  #queue(event) {
    this.#events.push(event);
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      const events = this.#events;
      this.#events = [];
      if (events.length) this.#send('git-workflow:workspace-events', events);
    }, EVENT_BATCH_MS);
  }

  #send(channel, message) {
    const window = this.#options.getWindow();
    if (window && !window.isDestroyed() && this.#options.isUnlocked()) window.webContents.send(channel, message);
  }
}
