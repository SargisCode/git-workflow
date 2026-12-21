import { button, h, icon } from '../../dom.js';
import { plural } from '../../format.js';
import { guarded, ws } from '../../workspace/api.js';
import { editEnvironment } from '../../workspace/environment-editor.js';
import { dependencyGraph } from '../../workspace/graph.js';
import { LogView } from '../../workspace/log-view.js';
import { draw, empty, facts, iconButton, menu, menuButton, onContextMenu, panel, pill, stamp, uptime } from '../../workspace/widgets.js';
import { pageHead, WorkspaceView } from '../../workspace/view.js';

const IDLE = new Set(['idle', 'stopped', 'failed']);
const UP = new Set(['started', 'ready', 'unhealthy', 'timeout']);
const DONE = new Set(['ready', 'completed']);
const TYPES = { run: ['Run configuration', 'circlePlay'], compose: ['Docker Compose', 'layers'], container: ['Container', 'container'], command: ['Command', 'terminal'] };
const WHEN = { started: 'started', ready: 'is ready', completed: 'has finished' };
const BAD = new Set(['failed', 'blocked', 'timeout', 'unhealthy', 'cancelled']);

export class EnvironmentsView extends WorkspaceView {
  name = 'environments';
  headed = true;
  selected = null;
  #component = null;
  #graphs = new Map();
  #empty;
  #layout;
  #side;
  #list;
  #detail;
  #log;

  title() {
    return 'Environments';
  }

  open(id) {
    if (this.selected !== id) this.#component = null;
    this.selected = id;
    if (this.mounted) this.update();
  }

  mount() {
    this.#list = h('div', { class: 'ws-list', 'data-scroll': 'environments' });
    this.#detail = h('div');
    this.#log = new LogView();
    this.#empty = h('div', { class: 'hub-empty' }, empty('layers', 'Start everything with one click', 'An environment combines databases, containers and commands. Each one starts when what it needs is ready.'));
    this.#side = h('aside', { class: 'ws-side', 'aria-label': 'Environments' }, this.#list);
    this.#layout = h('div', { class: 'ws-split' }, this.#side, h('div', { class: 'ws-detail column' }, this.#detail, this.#log.node));
    this.root.append(pageHead('environments', 'Manage your development environments', button('New environment', { kind: 'primary', iconName: 'plus', onClick: () => this.#create() })), this.#empty, this.#layout);
    this.every(() => 15_000, async () => {
      if (this.selected && this.data.docker.available) await ws('environments.get', { id: this.selected });
    });
  }

  unmounted() {
    this.#log?.close();
  }

  #environmentMenu(environment) {
    const actions = this.app.actions;
    const idle = ['idle', 'stopped'].includes(environment.status.state);
    return [
      { label: 'Open', icon: 'layers', run: () => this.open(environment.id) },
      idle ? { label: 'Start', icon: 'play', run: () => actions.startEnvironment(environment) } : { label: 'Restart', icon: 'restart', run: () => actions.restartEnvironment(environment) },
      idle ? null : { label: 'Stop', icon: 'stop', run: () => actions.stopEnvironment(environment) },
      environment.status.state === 'failed' ? { label: 'Retry failed', icon: 'restart', run: () => actions.retryEnvironment(environment) } : null,
      { label: 'Logs', icon: 'log', run: () => this.app.openLogs({ kind: 'environment', id: environment.id, name: environment.name }) },
      { label: 'Edit…', icon: 'edit', run: () => editEnvironment(this.app, environment) },
      '-',
      { label: 'Delete…', icon: 'trash', danger: true, run: () => guarded('environments.remove', { id: environment.id }) },
    ].filter(Boolean);
  }

  update() {
    const { environments } = this.data;
    if (!environments.some((entry) => entry.id === this.selected)) this.selected = environments[0]?.id ?? null;
    this.#empty.hidden = environments.length > 0;
    this.#layout.hidden = !environments.length;
    this.#side.hidden = environments.length < 2;
    this.#layout.classList.toggle('alone', environments.length < 2);
    draw(this.#list, [environments.map((entry) => [entry.id, entry.name, entry.status.state, entry.components.length]), this.selected], () => environments.map((entry) => onContextMenu(h('button', { type: 'button', class: `ws-item ${entry.id === this.selected ? 'active' : ''}`, 'aria-current': entry.id === this.selected ? 'true' : null, dataset: { focus: `environment-${entry.id}` }, onClick: () => this.open(entry.id) }, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, entry.name), h('span', { class: 'ws-sub' }, plural(entry.components.length, 'component')), pill(entry.status.state))), () => this.#environmentMenu(entry))));
    this.app.retitle();
    const environment = environments.find((entry) => entry.id === this.selected);
    if (!environment) return void this.#log.open(null);
    void this.#loadGraph(environment);
    this.#drawDetail(environment);
  }

  async #loadGraph(environment) {
    const known = this.#graphs.get(environment.id);
    const version = JSON.stringify([environment.updatedAt, environment.components.map((entry) => entry.missing)]);
    if (known?.version === version) return;
    this.#graphs.set(environment.id, { version, graph: known?.graph ?? null });
    const graph = await ws('environments.graph', { id: environment.id }).catch(() => null);
    this.#graphs.set(environment.id, { version, graph });
    if (this.mounted && this.selected === environment.id) this.update();
  }

  #drawDetail(environment) {
    const { status } = environment;
    const graph = this.#graphs.get(environment.id)?.graph;
    const component = status.components.find((entry) => entry.id === this.#component) ?? status.components.find((entry) => BAD.has(entry.state)) ?? null;
    draw(this.#detail, [environment, graph, component?.id], () => [
      h('div', { class: 'ws-detail-head' }, h('div', { class: 'list-main' }, h('h2', {}, environment.name, pill(status.state)), environment.description ? h('p', {}, environment.description) : null), h('div', { class: 'ws-actions' }, this.#buttons(environment), button('Logs', { iconName: 'log', title: 'Open the log of this environment in Logs', onClick: () => this.app.openLogs({ kind: 'environment', id: environment.id, name: environment.name }) }), menuButton('More for this environment', () => [
        { label: 'Edit…', icon: 'edit', disabled: Boolean(status.busy), run: () => editEnvironment(this.app, environment) },
        '-',
        { label: 'Delete…', icon: 'trash', danger: true, run: () => guarded('environments.remove', { id: environment.id }) },
      ]))),
      (graph?.problems ?? []).map((problem) => h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, problem.message))),
      graph && environment.components.length ? h('div', { class: 'env-top' }, dependencyGraph(graph, status, { selected: component?.id, detail: (node) => this.#portsOf(environment, node), onPick: (id) => this.#pick(id) }), this.#details(environment)) : null,
      environment.components.length ? h('ol', { class: 'components', 'aria-label': 'Components in the order they start' }, this.#ordered(environment, graph).map((entry, index) => this.#componentRow(environment, entry, index, component?.id))) : h('div', { class: 'ws-none' }, 'This environment has no components. Edit it to add one.'),
      component ? this.#componentCard(environment, component) : null,
    ]);
    if (component?.executionId) void this.#log.open({ kind: 'execution', id: component.executionId, name: component.name });
    else void this.#log.open({ kind: 'environment', id: environment.id, name: environment.name });
  }

  #portsOf(environment, node) {
    const { referenceId } = environment.components.find((entry) => entry.id === node.id) ?? {};
    const ports = this.store.configuration(referenceId)?.expectedPorts ?? [];
    return ports.length ? ports.map((port) => `:${port}`).join(' ') : TYPES[node.type]?.[0] ?? '';
  }

  #details(environment) {
    const started = environment.status.components.filter((entry) => UP.has(entry.state) && entry.startedAt).map((entry) => entry.startedAt);
    const since = started.length ? Math.min(...started) : null;
    return panel('Details', 'info', null, h('div', { class: 'env-details' }, facts([
      ['Started', since ? stamp(since) : 'Not running'],
      since ? ['Uptime', uptime(since)] : null,
      ['Components', String(environment.components.length)],
    ]), this.#progress(environment)));
  }

  #pick(id) {
    this.#component = id;
    this.update();
  }

  #ordered(environment, graph) {
    const states = new Map(environment.status.components.map((entry) => [entry.id, entry]));
    const known = new Map(environment.components.map((entry) => [entry.id, entry]));
    const order = [...new Set([...(graph?.layers.flat() ?? []), ...known.keys()])];
    return order.filter((id) => known.has(id)).map((id) => ({ ...known.get(id), ...states.get(id), enabled: known.get(id).enabled }));
  }

  #progress({ status, components }) {
    if (status.state === 'idle' || status.state === 'stopped') return null;
    const enabled = new Set(components.filter((entry) => entry.enabled).map((entry) => entry.id));
    const counted = status.components.filter((entry) => enabled.has(entry.id));
    const done = counted.filter((entry) => DONE.has(entry.state)).length;
    const text = `${done} of ${counted.length} ready`;
    return h('div', { class: 'env-progress' }, h('span', { class: 'ws-sub tabular' }, text), h('progress', { max: String(Math.max(1, counted.length)), value: String(done), 'aria-label': text }));
  }

  #needs(environment, id) {
    const names = new Map(environment.components.map((entry) => [entry.id, entry.name]));
    return environment.dependencies.filter((entry) => entry.targetId === id).map((entry) => `${names.get(entry.sourceId)} ${WHEN[entry.requirement] ?? ''}`.trim());
  }

  #componentRow(environment, component, index, selected) {
    const [type, iconName] = TYPES[component.type] ?? ['Component', 'layers'];
    const needs = this.#needs(environment, component.id);
    const { actions } = this.app;
    const busy = Boolean(environment.status.busy);
    const active = component.id === selected;
    const action = UP.has(component.state)
      ? iconButton('stop', `Stop ${component.name}`, () => actions.stopEnvironment(environment, [component.id]), { disabled: busy })
      : iconButton('play', `Start ${component.name}`, () => actions.startEnvironment(environment, { componentIds: [component.id] }), { disabled: busy });
    return h('li', { class: `ws-row ${active ? 'active' : ''} ${component.enabled ? '' : 'off'}` }, h('span', { class: 'component-order', 'aria-hidden': 'true' }, String(index + 1)), h('button', { type: 'button', class: 'link list-main', 'aria-current': active ? 'true' : null, dataset: { focus: `component-${component.id}` }, onClick: () => this.#pick(component.id) }, h('span', { class: 'list-title' }, icon(iconName), component.name), h('span', { class: 'ws-sub ellipsis' }, [type, needs.length ? `after ${needs.join(', ')}` : 'starts first', component.enabled ? null : 'turned off'].filter(Boolean).join(' · '))), pill(component.state ?? 'idle'), action);
  }

  #buttons(environment) {
    const { actions } = this.app;
    const { status, profiles } = environment;
    if (status.busy === 'starting') return button('Cancel and stop', { iconName: 'stop', onClick: () => actions.stopEnvironment(environment) });
    if (status.busy === 'stopping') return button('Stopping…', { disabled: true });
    const startButton = button('Start', { kind: 'primary', iconName: 'play', onClick: () => actions.startEnvironment(environment) });
    const profileButton = profiles.length ? button('Start a profile', { iconName: 'layers', onClick: () => menu(profileButton, profiles.map((profile) => ({ label: profile.name, run: () => actions.startEnvironment(environment, { profileId: profile.id }) }))) }) : null;
    const failed = status.components.some((entry) => BAD.has(entry.state));
    return [
      failed ? button('Retry failed', { kind: 'primary', iconName: 'restart', onClick: () => actions.retryEnvironment(environment) }) : null,
      IDLE.has(status.state) && !failed ? startButton : null,
      IDLE.has(status.state) ? null : [button('Restart', { iconName: 'restart', onClick: () => actions.restartEnvironment(environment) })],
      IDLE.has(status.state) && !status.canCleanUp ? null : button(status.canCleanUp ? 'Stop the rest' : 'Stop', { iconName: 'stop', onClick: () => actions.stopEnvironment(environment) }),
      profileButton,
    ];
  }

  #componentCard(environment, component) {
    const { actions } = this.app;
    const needs = this.#needs(environment, component.id);
    const up = UP.has(component.state);
    const { busy } = environment.status;
    const occupied = component.error?.code === 'port-occupied';
    return h(
      'section',
      { class: 'card ws-panel' },
      h('div', { class: 'card-head' }, h('span', { class: 'ws-panel-title' }, component.name, pill(component.state)), h('div', { class: 'ws-actions' }, component.executionId ? button('Open in Run Manager', { small: true, onClick: () => this.app.openExecution(component.executionId) }) : null, occupied ? button('Retry and ignore the port', { small: true, disabled: Boolean(busy), onClick: () => actions.retryEnvironment(environment, { ignorePorts: true }) }) : null, up ? button('Stop this', { small: true, iconName: 'stop', disabled: Boolean(busy), onClick: () => actions.stopEnvironment(environment, [component.id]) }) : button('Start this', { small: true, iconName: 'play', disabled: Boolean(busy), title: needs.length ? 'Also starts what it needs' : null, onClick: () => actions.startEnvironment(environment, { componentIds: [component.id] }) }))),
      component.error ? h('div', { class: 'banner error' }, icon('alert'), h('div', { class: 'grow' }, h('strong', {}, component.error.message), (component.error.recovery ?? []).length ? h('div', {}, component.error.recovery.join(' ')) : null, component.error.diagnostics ? h('details', { class: 'problem-detail' }, h('summary', {}, 'Technical detail'), h('pre', { class: 'ws-diagnostics selectable' }, component.error.diagnostics)) : null)) : null,
      facts([['Starts after', needs.join(', ') || 'Nothing'], component.detail && component.detail !== component.error?.message ? ['Detail', component.detail] : null, component.startedAt && up ? ['Running for', uptime(component.startedAt)] : null]),
    );
  }

  async #create() {
    const saved = await editEnvironment(this.app);
    if (saved) this.open(saved.id);
  }
}
