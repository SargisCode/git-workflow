import { button, h, icon, replace } from '../../dom.js';
import { confirm, toast } from '../../ui.js';
import { attempt, ws } from '../../workspace/api.js';
import { check, choose, commandText, field, number, parseCommand, readNumber, row, text } from '../../workspace/forms.js';
import { facts, iconButton } from '../../workspace/widgets.js';
import { pageHead, WorkspaceView } from '../../workspace/view.js';
import { shortcutOf } from './terminal.js';

const CATEGORIES = [['general', 'General', 'settings'], ['appearance', 'Appearance', 'palette'], ['navigation', 'Navigation', 'navigation'], ['terminal', 'Terminal', 'terminal'], ['projects', 'Projects', 'folder'], ['processes', 'Run Manager', 'circlePlay'], ['docker', 'Docker', 'container'], ['environments', 'Environments', 'layers'], ['logs', 'Logs', 'log'], ['monitoring', 'Monitoring', 'activity'], ['notifications', 'Notifications', 'bell'], ['security', 'Security', 'shield'], ['application', 'Application status', 'app']];
const LOCAL = new Set(['appearance', 'navigation', 'security', 'application']);
const EVENTS = { 'process.started': 'A process started', 'process.failed': 'A process failed', 'process.unhealthy': 'A health check failed', 'process.startup-timeout': 'A process is not ready in time', 'port.conflict': 'A port is already in use', 'docker.disconnected': 'Docker was disconnected', 'container.failed': 'A container failed or is unhealthy', 'environment.ready': 'An environment is ready', 'environment.failed': 'An environment did not start', 'environment.stopped': 'An environment stopped' };
const SHORTCUTS = { newSession: 'New terminal', closeSession: 'Close terminal', splitRight: 'Split to the right', splitDown: 'Split below', find: 'Find', nextSession: 'Next terminal', previousSession: 'Previous terminal' };
const PAGES = [['overview', 'Home'], ['projects', 'Projects'], ['runs', 'Run Manager'], ['terminal', 'Terminal'], ['docker', 'Docker'], ['environments', 'Environments'], ['monitoring', 'Monitoring'], ['logs', 'Logs'], ['git', 'Git']];

const words = async (input) => {
  if (!input.value.trim()) return null;
  const { executable, arguments: rest } = await parseCommand(input.value);
  return [executable, ...rest];
};

export class SettingsView extends WorkspaceView {
  name = 'settings';
  headed = true;
  #category = 'general';
  #nav;
  #panel;
  #drawn = null;

  title() {
    return 'Settings';
  }

  get category() {
    return this.#category;
  }

  home() {
    this.#category = 'general';
    this.#drawn = null;
  }

  open(category) {
    this.#category = CATEGORIES.some(([id]) => id === category) ? category : 'general';
    this.app.routed?.();
    this.#drawn = null;
    if (this.mounted) this.update();
  }

  mount() {
    this.#drawn = null;
    this.#nav = h('nav', { class: 'ws-side ws-settings-nav', 'aria-label': 'Settings' });
    this.#panel = h('div', { class: 'ws-detail ws-settings-panel' });
    this.root.append(pageHead('settings', 'Choose how Prism behaves'), h('div', { class: 'ws-split' }, this.#nav, this.#panel));
  }

  update() {
    if (this.#drawn === this.#category) return;
    this.#drawn = this.#category;
    replace(this.#nav, CATEGORIES.map(([id, label, iconName]) => h('button', { type: 'button', class: `ws-item ${id === this.#category ? 'active' : ''}`, 'aria-current': id === this.#category ? 'page' : null, onClick: () => this.open(id) }, icon(iconName), label)));
    const category = this.#category;
    if (LOCAL.has(category)) return void this[`_${category}`]();
    const { node, read } = this[`_${category}`](this.data.settings[category]);
    const save = async () => {
      const { ok } = await attempt(async () => ws('settings.update', { category, changes: await read() }), 'Saved.');
      if (!ok) return;
      await this.store.refresh();
      this.open(category);
    };
    const reset = async () => {
      if (!(await confirm({ title: 'Use the default settings?', description: `This resets “${CATEGORIES.find(([id]) => id === category)[1]}”.`, confirmLabel: 'Reset' }))) return;
      await attempt(() => ws('settings.reset', { category }), 'Reset.');
      await this.store.refresh();
      this.open(category);
    };
    replace(this.#panel, h('h2', {}, CATEGORIES.find(([id]) => id === category)[1]), node, h('div', { class: 'ws-actions start ws-settings-foot' }, button('Save', { kind: 'primary', onClick: save }), button('Reset to defaults', { kind: 'ghost', onClick: reset })));
  }

  _general(value) {
    const page = choose(PAGES, value.startupPage);
    const boxes = { confirmStop: check(value.confirmStop, 'Ask before stopping a process'), confirmTerminate: check(value.confirmTerminate, 'Ask before ending a process by force'), confirmCloseTerminal: check(value.confirmCloseTerminal, 'Ask before closing a terminal that is in use'), confirmQuit: check(value.confirmQuit, 'Ask before quitting while something is running') };
    return {
      node: h('div', { class: 'ws-stack' }, field('First page after signing in', page), field('Language', choose([['en', 'English']], 'en', { disabled: true }), 'English is the only language so far.'), Object.values(boxes).map((box) => box.node), h('p', { class: 'ws-sub' }, 'Deleting and removing always asks, whatever is chosen here. The theme is under Appearance.')),
      read: () => ({ startupPage: page.value, ...Object.fromEntries(Object.entries(boxes).map(([key, box]) => [key, box.input.checked])) }),
    };
  }

  _projects(value) {
    const directory = text(value.defaultDirectory, { placeholder: 'Chosen by the system' });
    const scan = check(value.scanSubfolders, 'Look in subfolders', 'For monorepos, and Compose files in folders such as infra.');
    const tasks = check(value.suggestTasks, 'Suggest tasks too, such as build and test');
    const editor = choose([['', 'First one found']], '');
    const custom = h('div', { class: 'ws-stack' });
    const entries = [];
    const add = (entry = { id: `custom-${Date.now()}`, name: '', executable: '', arguments: ['{path}'] }) => {
      const item = { id: entry.id, name: text(entry.name, { placeholder: 'Name' }), command: text(commandText(entry.executable, entry.arguments), { class: 'mono', placeholder: 'subl {path}' }) };
      item.node = h('div', { class: 'ws-inline' }, item.name, item.command, iconButton('trash', 'Remove this editor', () => {
        entries.splice(entries.indexOf(item), 1);
        item.node.remove();
      }, { kind: 'ghost' }));
      entries.push(item);
      custom.append(item.node);
    };
    for (const entry of value.editors) add(entry);
    void ws('editors.list').then((editors) => editor.append(...editors.map((entry) => h('option', { value: entry.id, selected: entry.id === value.defaultEditor }, entry.name))), () => {});
    return {
      node: h('div', { class: 'ws-stack' }, h('div', { class: 'field' }, 'Folder where the project picker opens', h('div', { class: 'ws-inline' }, directory, button('Choose…', { small: true, onClick: async () => {
        const { value: dir } = await attempt(() => ws('projects.choose', { purpose: 'directory' }));
        if (dir) directory.value = dir;
      } }))), scan.node, tasks.node, field('Default editor', editor), h('div', { class: 'field' }, 'Other editors', h('span', { class: 'ws-sub' }, 'Use {path} where the project folder belongs.'), custom, h('div', { class: 'ws-actions start' }, button('Add editor', { small: true, iconName: 'plus', onClick: () => add() })))),
      read: async () => ({ defaultDirectory: directory.value.trim(), scanSubfolders: scan.input.checked, suggestTasks: tasks.input.checked, defaultEditor: editor.value, editors: await Promise.all(entries.map(async (item) => ({ id: item.id, name: item.name.value.trim(), ...(await parseCommand(item.command.value)) }))) }),
    };
  }

  _processes(value) {
    const quit = choose([['stop', 'Stop the processes'], ['keep', 'Keep them running']], value.shutdownPolicy);
    const startup = number(value.startupTimeout / 1000);
    const shutdown = number(value.shutdownTimeout / 1000);
    const force = check(value.forceAfterTimeout, 'End a process by force when it does not stop in time');
    const restart = choose([['never', 'Never'], ['on-failure', 'When it fails'], ['always', 'Whenever it ends']], value.restartPolicy);
    const restarts = number(value.maxRestarts);
    const limit = number(value.maxConcurrent);
    return {
      node: h('div', { class: 'ws-stack' }, field('When Prism quits', quit, 'A command that must keep running has to be started with this setting; those already running are not changed.'), row(field('Time to become ready (s)', startup), field('Time to stop (s)', shutdown)), force.node, row(field('Restart new configurations', restart), field('At most', restarts)), field('Processes at the same time', limit), h('p', { class: 'ws-sub' }, 'Ready, stop and restart values are the defaults of new configurations.')),
      read: () => ({ shutdownPolicy: quit.value, startupTimeout: readNumber(startup, 'Time to become ready', { min: 1000, max: 3_600_000, scale: 1000 }), shutdownTimeout: readNumber(shutdown, 'Time to stop', { max: 600_000, scale: 1000 }), forceAfterTimeout: force.input.checked, restartPolicy: restart.value, maxRestarts: readNumber(restarts, 'Restarts', { min: 1, max: 100 }), maxConcurrent: readNumber(limit, 'Processes', { min: 1, max: 200 }) }),
    };
  }

  _terminal(value) {
    const shell = choose([['', 'System default']], '');
    const args = text(value.shellArguments ? commandText(value.shellArguments[0] ?? '', value.shellArguments.slice(1)) : '', { class: 'mono', placeholder: 'Chosen for the shell' });
    const directory = text(value.workingDirectory, { placeholder: 'Home folder' });
    const font = text(value.fontFamily, { placeholder: 'SF Mono, Menlo, Consolas' });
    const size = number(value.fontSize);
    const cursor = choose([['block', 'Block'], ['bar', 'Bar'], ['underline', 'Underline']], value.cursorStyle);
    const blink = check(value.cursorBlink, 'Blinking cursor');
    const scrollback = number(value.scrollback);
    const theme = choose([['app', 'Same as Prism'], ['dark', 'Dark'], ['light', 'Light']], value.theme);
    const shortcuts = Object.fromEntries(Object.entries(value.shortcuts).map(([key, shortcut]) => {
      const input = text(shortcut, { readonly: true, class: 'mono', 'aria-label': SHORTCUTS[key], onKeydown: (event) => {
        if (event.key === 'Tab' && !event.ctrlKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Backspace') input.value = '';
        else if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) input.value = shortcutOf(event);
      } });
      return [key, input];
    }));
    void ws('terminals.shells').then(({ shells }) => {
      const known = new Set(shells);
      const all = value.shell && !known.has(value.shell) ? [value.shell, ...shells] : shells;
      shell.append(...all.map((entry) => h('option', { value: entry, selected: entry === value.shell }, entry)));
    }, () => {});
    return {
      node: h('div', { class: 'ws-stack' }, row(field('Shell', shell), field('Shell arguments', args)), field('Starts in', directory, 'Terminals of a project start in its folder.'), row(field('Font', font), field('Size', size)), row(field('Cursor', cursor), field('Colours', theme), field('Lines kept', scrollback)), blink.node, h('div', { class: 'ws-panel-title' }, 'Shortcuts'), h('p', { class: 'ws-sub' }, 'Click a field and press the keys. Backspace removes a shortcut.'), h('div', { class: 'ws-shortcuts' }, Object.entries(shortcuts).map(([key, input]) => field(SHORTCUTS[key], input)))),
      read: async () => {
        const chosen = Object.fromEntries(Object.entries(shortcuts).map(([key, input]) => [key, input.value]));
        const used = Object.values(chosen).filter(Boolean);
        if (new Set(used).size !== used.length) throw new Error('Two actions have the same shortcut.');
        return { shell: shell.value, shellArguments: await words(args), workingDirectory: directory.value.trim(), fontFamily: font.value.trim(), fontSize: readNumber(size, 'Size', { min: 8, max: 32 }), cursorStyle: cursor.value, cursorBlink: blink.input.checked, scrollback: readNumber(scrollback, 'Lines kept', { min: 100, max: 100_000 }), theme: theme.value, shortcuts: chosen };
      },
    };
  }

  _docker(value) {
    const context = choose([['', 'The active context']], '');
    const executable = text(value.executable, { placeholder: 'Found automatically', class: 'mono' });
    const compose = text(value.composeExecutable, { placeholder: 'docker compose', class: 'mono' });
    const timeout = number(value.commandTimeout / 1000);
    const interval = number(value.monitoringInterval / 1000);
    const scope = choose([['dangling', 'Images without a name'], ['unused', 'Every image no container uses']], value.pruneScope);
    void ws('docker.contexts').catch(() => []).then((contexts) => {
      const names = contexts.map((entry) => entry.name);
      if (value.context && !names.includes(value.context)) names.unshift(value.context);
      context.append(...names.map((name) => h('option', { value: name, selected: name === value.context }, name)));
    });
    return {
      node: h('div', { class: 'ws-stack' }, field('Context', context, 'Used only inside Prism. The context of your command line is not changed.'), row(field('Docker command', executable), field('Compose command', compose, 'Only for a separate docker-compose program')), row(field('Give up after (s)', timeout), field('Check the state every (s)', interval)), field('“Remove images” offers', scope)),
      read: () => ({ context: context.value, executable: executable.value.trim(), composeExecutable: compose.value.trim(), commandTimeout: readNumber(timeout, 'Give up after', { min: 2000, max: 600_000, scale: 1000 }), monitoringInterval: readNumber(interval, 'Interval', { min: 2000, max: 600_000, scale: 1000 }), pruneScope: scope.value }),
    };
  }

  _logs(value) {
    const lines = number(value.bufferLines);
    const size = number(value.fileSizeMb);
    const kept = number(value.retainedExecutions);
    const days = number(value.retentionDays);
    const format = choose([['text', 'Text'], ['json', 'JSON']], value.exportFormat);
    return {
      node: h('div', { class: 'ws-stack' }, row(field('Lines kept in memory for each process', lines), field('Largest log file (MB)', size)), row(field('Runs kept', kept), field('Days kept', days)), field('Export as', format), h('p', { class: 'ws-sub' }, 'Values of secret variables are replaced before a log is written. Other sensitive text that a program prints is not recognized.')),
      read: () => ({ bufferLines: readNumber(lines, 'Lines', { min: 100, max: 100_000 }), fileSizeMb: readNumber(size, 'Size', { min: 1, max: 500 }), retainedExecutions: readNumber(kept, 'Runs', { min: 1, max: 5000 }), retentionDays: readNumber(days, 'Days', { min: 1, max: 365 }), exportFormat: format.value }),
    };
  }

  _monitoring(value) {
    const interval = number(value.interval / 1000);
    return { node: h('div', { class: 'ws-stack' }, field('Measure every (s)', interval, 'Only while a page that shows the values is open.')), read: () => ({ interval: readNumber(interval, 'Interval', { min: 1000, max: 600_000, scale: 1000 }) }) };
  }

  _notifications(value) {
    const inApp = check(value.inApp, 'Show messages in Prism');
    const system = check(value.system, 'Show system notifications', 'Only while Prism is in the background and not locked.');
    const severity = choose([['info', 'Everything'], ['warning', 'Warnings and errors'], ['error', 'Errors only']], value.minimumSeverity);
    const events = Object.entries(EVENTS).map(([key, label]) => [key, check(value.events[key], label)]);
    return {
      node: h('div', { class: 'ws-stack' }, inApp.node, system.node, field('Importance', severity), h('div', { class: 'ws-panel-title' }, 'Tell me when'), events.map(([, box]) => box.node)),
      read: () => ({ inApp: inApp.input.checked, system: system.input.checked, minimumSeverity: severity.value, events: Object.fromEntries(events.map(([key, box]) => [key, box.input.checked])) }),
    };
  }

  _appearance() {
    replace(this.#panel, h('h2', {}, 'Appearance'), h('div', { class: 'ws-stack' }, h('div', { class: 'field' }, 'Theme', this.app.appearancePicker()), h('p', { class: 'ws-sub' }, 'System follows the light or dark setting of your computer. Animations are reduced when the system asks for reduced motion.'), h('div', { class: 'field' }, 'Terminal colours', h('span', { class: 'ws-sub' }, 'Terminals follow the theme unless you choose otherwise under Terminal.'), h('div', {}, button('Terminal settings', { small: true, onClick: () => this.open('terminal') })))));
  }

  _navigation() {
    const collapsed = check(this.app.sidebar.collapsed, 'Collapse the sidebar', 'Only icons are shown; point at one to see its name. ⌘B on macOS or Ctrl+B elsewhere switches it. Narrow windows always start collapsed.');
    const save = () => {
      this.app.sidebar.collapsed = collapsed.input.checked;
      this.app.routed();
      toast('success', 'Saved.');
    };
    replace(this.#panel, h('h2', {}, 'Navigation'), h('div', { class: 'ws-stack' }, collapsed.node, h('p', { class: 'ws-sub' }, 'The first page after signing in is chosen under General.')), h('div', { class: 'ws-actions start ws-settings-foot' }, button('Save', { kind: 'primary', onClick: save })));
  }

  _environments(value) {
    const stop = check(value.confirmStop, 'Ask before stopping an environment', 'Stopping an environment stops its processes and containers in reverse order. Containers are never deleted.');
    const log = check(value.openLogOnFailure, 'Open the log when an environment does not start');
    return {
      node: h('div', { class: 'ws-stack' }, stop.node, log.node, h('p', { class: 'ws-sub' }, 'Notifications about environments are chosen under Notifications.')),
      read: () => ({ confirmStop: stop.input.checked, openLogOnFailure: log.input.checked }),
    };
  }

  async _application() {
    const [settings, status] = await Promise.all([attempt(() => ws('settings.get')), this.app.call('updates.status').catch(() => null)]);
    if (!settings.ok || this.#category !== 'application') return;
    const latest = status?.latest?.newer ? status.latest : null;
    replace(
      this.#panel,
      h('h2', {}, 'Application status'),
      latest ? h('div', { class: 'banner ok' }, icon('download'), h('span', { class: 'grow' }, `Prism ${latest.version} is available.`)) : null,
      facts([['Version', status?.current ?? '—'], ['Updates', latest ? `Version ${latest.version} is available` : 'Up to date as of the last check'], ['Data folder', h('code', { class: 'selectable' }, settings.value.dataDirectory)]]),
      h('div', { class: 'ws-actions start' }, button('Check for updates', { iconName: 'download', busy: true, onClick: async () => {
        await this.app.updates.check();
        this.#drawn = null;
        this.update();
      } }), button('Account…', { iconName: 'user', onClick: () => this.app.command('account') })),
    );
  }

  async _security() {
    return this.#security();
  }

  async #security() {
    const { ok, value } = await attempt(() => ws('settings.get'));
    if (!ok || this.#category !== 'security') return;
    const { secretStore, dataDirectory } = value;
    replace(
      this.#panel,
      h('h2', {}, 'Security and storage'),
      h('div', { class: `banner ${secretStore.available ? 'ok' : ''}` }, icon(secretStore.available ? 'lock' : 'alert'), h('span', { class: 'grow' }, secretStore.available ? `Secret variables are encrypted with a key from ${secretStore.name}.` : `Secret variables cannot be saved. ${secretStore.reason ?? ''}`)),
      h('ul', { class: 'ws-consequences' }, ['Commands run directly, without a shell, and with your own user rights. They can do anything you can do.', 'Other variables are stored readable in the workspace database. Names that look sensitive are hidden on screen until you show them.', 'Terminals are not recorded on disk.', 'A process started here runs with the environment Prism got when it opened.', 'Locking Prism hides everything here. Processes keep running.'].map((line) => h('li', {}, line))),
      h('div', { class: 'field' }, 'Data folder', h('code', { class: 'selectable' }, dataDirectory)),
      h('div', { class: 'ws-actions start' }, button('Account settings…', { iconName: 'user', onClick: () => this.app.command('account') })),
    );
  }
}

