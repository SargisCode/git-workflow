import { button, h, icon } from '../../dom.js';
import { attempt, guarded, ws } from '../../workspace/api.js';
import { editConfiguration } from '../../workspace/configuration-editor.js';
import { LogView } from '../../workspace/log-view.js';
import { LIVE } from '../../workspace/store.js';
import { bytes, draw, duration, empty, executionPill, facts, menuButton, onContextMenu, percent, pill, stamp, tabs, uptime } from '../../workspace/widgets.js';
import { pageHead, tabBar, WorkspaceView } from '../../workspace/view.js';
import { configurationRow } from './projects.js';

const READINESS = { pending: 'Waiting', started: 'Started, not ready yet', ready: 'Ready', timeout: 'Not ready in time', unhealthy: 'Unhealthy', failed: 'Failed' };

export class RunsView extends WorkspaceView {
  name = 'runs';
  headed = true;
  selected = null;
  #tab = 'configurations';
  #configuration = null;
  #details = false;
  #metrics = new Map();
  #visited = new Set();
  #list;
  #info;
  #tabs;
  #search;
  #log;
  #logHost;
  #input;

  title() {
    return 'Run Manager';
  }

  open(executionId) {
    this.#configuration = null;
    this.selected = executionId;
    if (this.mounted) this.update();
  }

  show(tab, configurationId = null) {
    this.#tab = tab;
    this.#configuration = configurationId;
    if (this.mounted) this.update();
  }

  mount() {
    this.#search = h('input', { type: 'search', placeholder: 'Search by name, command or project', 'aria-label': 'Search by name, command or project', onInput: () => this.update() });
    this.#tabs = h('div');
    this.#list = h('div', { class: 'ws-list', 'data-scroll': 'runs' });
    this.#info = h('div', { class: 'ws-run-info' });
    this.#log = new LogView({ limit: this.data.settings.logs.bufferLines });
    this.#input = h('input', { type: 'text', class: 'mono', placeholder: 'Send a line to the process', 'aria-label': 'Send a line to the process', spellcheck: 'false', onKeydown: (event) => event.key === 'Enter' && void this.#send() });
    this.#logHost = h('div', { class: 'ws-run-log' }, this.#log.node, h('div', { class: 'ws-inline' }, this.#input, button('Send', { onClick: () => this.#send() })));
    this.root.append(
      pageHead('runs', 'Start, watch and stop your commands', button('Stop all', { iconName: 'stop', onClick: () => this.app.actions.stopAll() }), button('New configuration', { kind: 'primary', iconName: 'plus', onClick: () => this.#create() })),
      tabBar(this.#tabs),
      h('div', { class: 'ws-split wide-side' }, h('aside', { class: 'ws-side', 'aria-label': 'Commands and runs' }, h('div', { class: 'ws-side-tools' }, this.#search), this.#list), h('div', { class: 'ws-detail column' }, this.#info, this.#logHost)),
    );
    this.every(() => this.data.settings?.monitoring.interval ?? 3000, async () => {
      if (!this.data.executions.some((entry) => LIVE.has(entry.state))) return;
      this.#metrics = new Map((await ws('monitoring.processes')).map((entry) => [entry.executionId, entry]));
      if (this.mounted) this.#drawInfo();
    });
  }

  unmounted() {
    this.#log?.close();
  }

  update() {
    const { executions } = this.data;
    const live = executions.filter((entry) => LIVE.has(entry.state));
    const failed = this.store.failedRuns();
    this.#select(live, executions);
    draw(this.#tabs, [this.#tab, live.length, failed.length], () => tabs([['configurations', 'Configurations'], ['running', 'Running', live.length], ['failed', 'Failed', failed.length], ['history', 'History']], this.#tab, (tab) => {
      this.#tab = tab;
      this.update();
    }, 'Run Manager lists'));
    if (this.#tab === 'configurations') this.#drawConfigurations();
    else this.#drawExecutions({ running: live, failed, history: executions }[this.#tab]);
    this.#drawInfo();
  }

  #select(live, executions) {
    if (this.#configuration && !this.store.configuration(this.#configuration)) this.#configuration = null;
    if (this.#configuration) {
      this.selected = this.store.latest(this.#configuration)?.id ?? null;
      return;
    }
    const successor = LIVE.has(this.store.execution(this.selected)?.state) ? null : executions.find((entry) => entry.restartOf === this.selected);
    if (this.selected && successor && !this.#visited.has(successor.id)) this.selected = successor.id;
    this.#visited.add(this.selected);
    if (!this.store.execution(this.selected)) this.selected = (live[0] ?? executions[0])?.id ?? null;
  }

  #matches(...values) {
    const query = this.#search.value.trim().toLowerCase();
    return values.some((value) => value?.toLowerCase().includes(query));
  }

  #drawConfigurations() {
    const { configurations, executions, projects } = this.data;
    const shown = configurations.filter((entry) => this.#matches(entry.name, entry.command, this.store.project(entry.projectId)?.name));
    const groups = projects.map((project) => [project, shown.filter((entry) => entry.projectId === project.id)]).filter(([, entries]) => entries.length);
    const current = this.#configuration ?? this.store.execution(this.selected)?.configurationId ?? null;
    draw(this.#list, ['configurations', current, groups.map(([project, entries]) => [project.id, project.name, project.availabilityStatus, entries]), executions.slice(0, 80).map((entry) => [entry.id, entry.state, entry.readiness, entry.nextRestartAt])], () => {
      if (groups.length) return groups.map(([project, entries]) => h('section', {}, h('h3', { class: 'ws-group' }, project.name), entries.map((entry) => configurationRow(this.app, entry, { active: entry.id === current, onOpen: () => this.show('configurations', entry.id) }))));
      if (configurations.length) return h('div', { class: 'ws-none' }, 'No command matches.');
      return empty('play', 'No commands yet', 'Save the commands you run every day, then start and stop them here.', button('New configuration', { onClick: () => this.#create() }));
    });
  }

  #drawExecutions(entries) {
    const shown = entries.filter((entry) => this.#matches(entry.name, entry.command, entry.projectName));
    const none = { running: 'No process is running.', failed: 'No command failed in its last run.', history: 'No runs recorded.' }[this.#tab];
    draw(this.#list, [this.#tab, shown.map((entry) => [entry.id, entry.state, entry.readiness, entry.stoppedAt]), this.selected], () => [
      this.#tab === 'history' && entries.length ? h('div', { class: 'ws-actions' }, button('Clear history…', { small: true, kind: 'ghost', onClick: () => guarded('executions.clearHistory', {}, { confirmLabel: 'Clear' }) })) : null,
      shown.length ? shown.map((entry) => this.#execution(entry)) : h('div', { class: 'ws-none' }, entries.length ? 'No run matches.' : none),
    ]);
  }

  #execution(entry) {
    const node = h('button', { type: 'button', class: `ws-item ${entry.id === this.selected ? 'active' : ''}`, 'aria-current': entry.id === this.selected ? 'true' : null, dataset: { focus: `run-${entry.id}` }, onClick: () => this.open(entry.id) }, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, entry.name), h('span', { class: 'ws-sub ellipsis' }, [entry.projectName, stamp(entry.startedAt)].filter(Boolean).join(', '))), executionPill(entry));
    const live = LIVE.has(entry.state);
    return onContextMenu(node, () => [
      { label: 'Open', icon: 'info', run: () => this.open(entry.id) },
      live ? { label: 'Restart', icon: 'restart', run: () => this.app.actions.restart(entry) } : null,
      live ? { label: 'Stop', icon: 'stop', run: () => this.app.actions.stop(entry) } : null,
      { label: 'Show in Logs', icon: 'log', run: () => this.app.openLogs({ kind: 'execution', id: entry.id, name: entry.name }) },
      entry.projectId ? { label: 'Terminal in the project', icon: 'terminal', run: () => this.app.actions.openTerminal({ projectId: entry.projectId }) } : null,
      live ? '-' : null,
      live ? { label: 'Force stop…', icon: 'stop', danger: true, run: () => this.app.actions.terminate(entry) } : null,
    ].filter(Boolean));
  }

  #drawInfo() {
    const entry = this.store.execution(this.selected);
    const configuration = entry ? null : this.store.configuration(this.#configuration);
    this.#logHost.hidden = !entry;
    if (!entry) {
      void this.#log.open(null);
      draw(this.#info, ['none', configuration], () => (configuration ? this.#idle(configuration) : empty('terminal', 'No process selected', 'Start a command to see its state and output here.')));
      return;
    }
    const live = LIVE.has(entry.state);
    const metrics = live ? this.#metrics.get(entry.id) : null;
    this.#input.parentElement.hidden = !live || !entry.acceptsInput || Boolean(entry.terminalSessionId);
    draw(this.#info, [entry, metrics, this.#details], () => [
      h('div', { class: 'ws-detail-head' }, h('div', { class: 'list-main' }, h('h2', {}, entry.name, executionPill(entry)), h('code', { class: 'selectable ws-command' }, entry.command)), h('div', { class: 'ws-actions' }, this.#actions(entry, live))),
      entry.error ? this.#failure(entry.error) : null,
      entry.nextRestartAt ? h('div', { class: 'banner' }, icon('restart'), h('span', { class: 'grow' }, 'It is started again automatically.'), button('Cancel restart', { small: true, onClick: () => this.app.actions.cancelRestart(entry) })) : null,
      this.#facts(entry, live, metrics),
    ]);
    void this.#log.open({ kind: 'execution', id: entry.id, name: entry.name });
  }

  #idle(configuration) {
    const project = this.store.project(configuration.projectId);
    return [
      h('div', { class: 'ws-detail-head' }, h('div', { class: 'list-main' }, h('h2', {}, configuration.name, pill('idle', 'Not run yet')), h('code', { class: 'selectable ws-command' }, configuration.command)), h('div', { class: 'ws-actions' }, button('Edit…', { iconName: 'edit', onClick: () => editConfiguration(this.app, { configuration }) }), button('Start', { kind: 'primary', iconName: 'play', disabled: project?.availabilityStatus !== 'available', onClick: () => this.app.actions.start(configuration) }))),
      facts([['Project', project?.name], configuration.expectedPorts?.length ? ['Expected ports', configuration.expectedPorts.join(', ')] : null, ['Output', 'Appears here after the first start']]),
    ];
  }

  #actions(entry, live) {
    const { app } = this;
    const { actions } = app;
    const stopping = entry.state === 'stopping';
    const more = menuButton(`More for ${entry.name}`, () => [
      entry.projectId ? { label: 'Open the project', icon: 'folder', run: () => app.openProject(entry.projectId) } : null,
      entry.projectId ? { label: 'Terminal in the project', icon: 'terminal', run: () => actions.openTerminal({ projectId: entry.projectId }) } : null,
      { label: 'Show in Logs', icon: 'log', run: () => app.openLogs({ kind: 'execution', id: entry.id, name: entry.name }) },
      live ? '-' : null,
      live ? { label: 'Force stop…', icon: 'stop', danger: true, title: 'End it immediately, without letting it finish', run: () => actions.terminate(entry) } : null,
    ].filter(Boolean));
    if (!live) return [button('Run again', { kind: 'primary', iconName: 'restart', busy: true, onClick: () => actions.restart(entry) }), more];
    return [
      entry.terminalSessionId ? button('Open terminal', { iconName: 'terminal', onClick: () => app.openTerminal(entry.terminalSessionId) }) : null,
      button('Restart', { iconName: 'restart', disabled: stopping, onClick: () => actions.restart(entry) }),
      button('Stop', { iconName: 'stop', disabled: stopping, onClick: () => actions.stop(entry) }),
      more,
    ];
  }

  #failure(error) {
    return h('div', { class: 'banner error' }, icon('alert'), h('div', { class: 'grow' }, h('strong', {}, error.message), error.recovery?.length ? h('div', {}, error.recovery.join(' ')) : null, error.diagnostics ? h('details', { class: 'problem-detail' }, h('summary', {}, 'Technical detail'), h('pre', { class: 'selectable ws-diagnostics' }, error.diagnostics)) : null));
  }

  #facts(entry, live, metrics) {
    const ports = this.store.configuration(entry.configurationId)?.expectedPorts ?? [];
    const line = live
      ? [entry.projectName, entry.pid ? `PID ${entry.pid}` : null, uptime(entry.startedAt), ports.length ? `Port ${ports.join(', ')}` : null, metrics ? `${percent(metrics.cpu)} processor` : null, metrics ? bytes(metrics.memory) : null]
      : [entry.projectName, entry.exitCode === null ? null : `Exit code ${entry.exitCode}`, entry.stoppedAt ? `Ended ${stamp(entry.stoppedAt)}` : null, entry.stoppedAt ? `Ran for ${duration(entry.stoppedAt - entry.startedAt)}` : null];
    return h('details', { class: 'run-details', open: this.#details, onToggle: (event) => {
      this.#details = event.currentTarget.open;
    } }, h('summary', { dataset: { focus: 'run-details' } }, h('span', { class: 'run-line' }, line.filter(Boolean).map((part) => h('span', {}, part))), h('span', { class: 'run-more' }, 'Details', icon('chevron'))), facts([
      live ? ['Readiness', `${READINESS[entry.readiness] ?? entry.readiness}${entry.healthDetail ? `. ${entry.healthDetail}` : ''}`] : null,
      live || entry.exitCode !== null ? null : ['Exit code', entry.signal ? `Signal ${entry.signal}` : 'Not known'],
      ['Started', stamp(entry.startedAt)],
      entry.parentPid ? ['Parent process', String(entry.parentPid)] : null,
      metrics ? ['Processes in tree', String(metrics.processes.length)] : null,
      ['Folder', entry.workingDirectory],
      entry.keepsRunning ? ['When quitting', 'Keeps running'] : null,
      entry.restartCount ? ['Automatic restarts', String(entry.restartCount)] : null,
    ]));
  }

  async #send() {
    const { value } = this.#input;
    this.#input.value = '';
    await attempt(() => ws('executions.input', { id: this.selected, data: `${value}\n` }));
  }

  #create() {
    if (!this.data.projects.length) return this.app.show('projects');
    return editConfiguration(this.app);
  }
}

