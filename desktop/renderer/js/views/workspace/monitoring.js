import { button, h, icon } from '../../dom.js';
import { plural } from '../../format.js';
import { attempt, guarded, ws } from '../../workspace/api.js';
import { LIVE } from '../../workspace/store.js';
import { bytes, draw, iconButton, menuButton, meter, panel, percent, pill, problem, searchInput, table, tabs, trend, uptime } from '../../workspace/widgets.js';
import { pageHead, tabBar, WorkspaceView } from '../../workspace/view.js';

const KEEP = 240;
const TABS = [['system', 'Overview'], ['processes', 'Processes'], ['ports', 'Ports'], ['containers', 'Containers'], ['services', 'Services']];
const READY = { pending: 'waiting', started: 'started', ready: 'ready', timeout: 'timeout', unhealthy: 'unhealthy', failed: 'failed' };

export class MonitoringView extends WorkspaceView {
  name = 'monitoring';
  headed = true;
  #tab = 'system';
  #samples = [];
  #system = null;
  #processes = [];
  #ports = null;
  #containers = [];
  #stats = new Map();
  #tabs;
  #body;
  #onlyOwn;
  #search;
  #searchBox;

  title() {
    return 'Monitoring';
  }

  get tab() {
    return this.#tab;
  }

  home() {
    this.#tab = 'system';
  }

  open(tab) {
    this.#tab = TABS.some(([id]) => id === tab) ? tab : 'system';
    if (this.mounted) this.update();
    if (this.#tab === 'ports') void this.#loadPorts();
  }

  openLogs(source) {
    this.app.openLogs(source);
  }

  mount() {
    this.#tabs = h('div');
    this.#body = h('div', { class: 'ws-monitor-body' });
    this.#onlyOwn = h('input', { type: 'checkbox', onChange: () => this.#draw() });
    const search = searchInput('Port, process or project', () => this.#draw());
    this.#search = search.input;
    this.#searchBox = search.node;
    this.root.append(pageHead('monitoring', 'Watch the system, processes and ports', button('Refresh', { iconName: 'refresh', busy: true, onClick: () => this.reload() })), tabBar(this.#tabs), this.#body);
    this.every(() => this.data.settings?.monitoring.interval ?? 3000, () => this.#measure());
    this.every(() => 10_000, () => this.#loadContainers());
  }

  async reload() {
    await Promise.all([this.#measure(), this.#loadContainers(), this.#tab === 'ports' ? this.#loadPorts() : null]);
  }

  async #measure() {
    const [system, processes] = await Promise.all([ws('monitoring.system'), ws('monitoring.processes')]);
    this.#system = system;
    this.#processes = processes;
    this.#samples.push({ at: system.measuredAt, cpu: system.cpu, memory: system.memory?.used ?? null });
    this.#samples = this.#samples.slice(-KEEP);
    if (this.#tab === 'ports') this.#ports = await ws('monitoring.ports');
    else this.#ports ??= await ws('monitoring.ports').catch(() => null);
    if (this.mounted) this.#draw();
  }

  async #loadContainers() {
    if (this.#tab === 'system') this.#ports = await ws('monitoring.ports').catch(() => this.#ports);
    if (!this.data.docker.available) {
      this.#containers = [];
      return;
    }
    this.#containers = await ws('containers.list').catch(() => []);
    if (this.#tab === 'containers') {
      const stats = await ws('docker.stats').catch(() => null);
      this.#stats = new Map((stats?.containers ?? []).map((entry) => [entry.id, entry]));
    }
    if (this.mounted) this.#draw();
  }

  update() {
    draw(this.#tabs, this.#tab, () => tabs(TABS, this.#tab, (tab) => this.open(tab), 'Monitoring'));
    this.#draw();
  }

  async #loadPorts() {
    const { ok, value } = await attempt(() => ws('monitoring.ports'));
    if (ok) this.#ports = value;
    this.#draw();
  }

  #draw() {
    if (this.#tab === 'system') this.#drawOverview();
    if (this.#tab === 'processes') draw(this.#body, ['processes', this.#processes], () => this.#processTable());
    if (this.#tab === 'containers') draw(this.#body, ['containers', this.#containers, [...this.#stats], this.data.docker.available], () => this.#containerTable());
    if (this.#tab === 'services') draw(this.#body, ['services', this.data.executions.filter((entry) => LIVE.has(entry.state)), this.data.environments.map((entry) => entry.status)], () => this.#services());
    if (this.#tab === 'ports') this.#drawPorts();
  }

  #drawOverview() {
    const problems = this.#problems();
    draw(this.#body, ['system', problems.map(({ title, text }) => [title, text]), this.#ports === null, this.#samples.at(-1)?.at, this.#processes.length], () => [
      problems.length ? panel(plural(problems.length, 'problem'), 'alert', null, h('div', { role: 'list' }, problems.map((entry) => problem(entry)))) : h('div', { class: 'banner ok' }, icon('circleCheck'), h('span', { class: 'grow' }, this.#ports === null ? 'No failed or unhealthy service. Ports are being read…' : 'No failed or unhealthy service, and no port conflict.')),
      this.#resources(),
    ]);
  }

  #problems() {
    const { app } = this;
    const failed = this.store.failedRuns().map((entry) => ({ title: `${entry.name} failed`, where: entry.projectName, text: entry.error?.message ?? `Exit code ${entry.exitCode ?? 'not known'}.`, actions: [button('Show output', { small: true, onClick: () => app.openExecution(entry.id) })] }));
    const unwell = this.data.executions.filter((entry) => entry.state === 'running' && ['unhealthy', 'timeout'].includes(entry.readiness)).map((entry) => ({ tone: 'amber', iconName: 'alert', title: `${entry.name} is ${entry.readiness === 'timeout' ? 'not ready in time' : 'unhealthy'}`, where: entry.projectName, text: entry.healthDetail, actions: [button('Show output', { small: true, onClick: () => app.openExecution(entry.id) })] }));
    const containers = this.#containers.filter((entry) => entry.health === 'unhealthy').map((entry) => ({ tone: 'amber', iconName: 'container', title: `${entry.name} is unhealthy`, where: 'Container', text: entry.image, actions: [button('Open', { small: true, onClick: () => app.openContainer(entry.id) })] }));
    const ports = [...this.#conflicts()].map(([port, names]) => ({ tone: 'amber', iconName: 'port', title: `Port ${port} is taken by another program`, text: `${names.join(', ')} cannot start until it is free.`, actions: [button('Show ports', { small: true, onClick: () => this.open('ports') })] }));
    return [...failed, ...unwell, ...containers, ...ports];
  }

  #resources() {
    if (!this.#system) return h('div', { class: 'ws-none' }, 'Measuring…');
    const { memory, disk, loadAverage, cores } = this.#system;
    return [
      h('div', { class: 'metric-row' },
        meter('Processor', this.#system.cpu, plural(cores, 'core')),
        memory ? meter('Memory', (memory.used / memory.total) * 100, `${bytes(memory.used)} of ${bytes(memory.total)}`) : null,
        disk ? meter('Disk', ((disk.total - disk.available) / disk.total) * 100, `${bytes(disk.available)} free of ${bytes(disk.total)}`) : null,
        h('button', { type: 'button', class: 'metric link-card', onClick: () => this.open('processes') }, h('span', { class: 'metric-label' }, icon('circlePlay'), 'Processes started here'), h('strong', { class: 'metric-value' }, String(this.#processes.length)), h('span', { class: 'ws-sub' }, `${bytes(this.#processes.reduce((sum, entry) => sum + (entry.memory ?? 0), 0))} memory in total`))),
      h('div', { class: 'ws-trends' }, trend('Processor', this.#samples.map(({ at, cpu }) => ({ at, value: cpu })), { max: 100, format: percent }), memory ? trend('Memory in use', this.#samples.map(({ at, memory: value }) => ({ at, value })), { max: memory.total, format: bytes }) : null),
      h('p', { class: 'ws-sub' }, [disk ? `Disk: ${bytes(disk.available)} of ${bytes(disk.total)} available` : null, loadAverage === null ? null : `Load: ${loadAverage.toFixed(2)} on ${cores} cores`, 'Measured while this page is open.'].filter(Boolean).join('. ')),
    ];
  }

  #processTable() {
    const names = new Map(this.data.executions.map((entry) => [entry.id, entry]));
    return table(
      [
        { label: 'Process', class: 'lead', sort: (entry) => names.get(entry.executionId)?.name ?? '', cell: (entry) => h('button', { type: 'button', class: 'link list-title', onClick: () => this.app.openExecution(entry.executionId) }, names.get(entry.executionId)?.name ?? entry.executionId) },
        { label: 'Project', sort: (entry) => names.get(entry.executionId)?.projectName ?? '', cell: (entry) => names.get(entry.executionId)?.projectName ?? '—' },
        { label: 'PID', class: 'num', cell: (entry) => String(entry.pid) },
        { label: 'Processor', class: 'num', sort: (entry) => entry.cpu ?? 0, cell: (entry) => percent(entry.cpu) },
        { label: 'Memory', class: 'num', sort: (entry) => entry.memory ?? 0, cell: (entry) => bytes(entry.memory) },
        { label: 'In tree', class: 'num', cell: (entry) => h('span', { title: entry.processes.map((item) => `${item.pid}  ${item.command}`).join('\n') }, String(entry.processes.length)) },
        { label: 'Running for', class: 'num', cell: (entry) => (names.get(entry.executionId) ? uptime(names.get(entry.executionId).startedAt) : '—') },
        { label: '', class: 'actions', cell: (entry) => this.#processActions(names.get(entry.executionId)) },
      ],
      this.#processes,
      { id: 'monitoring-processes', empty: 'No process started by Prism is running.' },
    );
  }

  #processActions(execution) {
    if (!execution) return null;
    return h('div', { class: 'row-actions' }, iconButton('log', `Logs of ${execution.name}`, () => this.app.openLogs({ kind: 'execution', id: execution.id, name: execution.name })), iconButton('stop', `Stop ${execution.name}`, () => this.app.actions.stop(execution), { disabled: execution.state === 'stopping' }));
  }

  #containerTable() {
    if (!this.data.docker.available) return h('div', { class: 'ws-none boxed' }, 'Docker is not connected.');
    const running = this.#containers.filter((entry) => entry.state === 'running');
    return table(
      [
        { label: 'Container', class: 'lead', sort: (entry) => entry.name, cell: (entry) => h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, entry.name), h('span', { class: 'ws-sub ellipsis' }, entry.image)) },
        { label: 'Status', cell: (entry) => pill(entry.health === 'unhealthy' ? 'unhealthy' : entry.state) },
        { label: 'Processor', class: 'num', sort: (entry) => this.#stats.get(entry.id)?.cpu ?? -1, cell: (entry) => percent(this.#stats.get(entry.id)?.cpu) },
        { label: 'Memory', class: 'num', sort: (entry) => this.#stats.get(entry.id)?.memory ?? -1, cell: (entry) => bytes(this.#stats.get(entry.id)?.memory) },
        { label: 'Network in / out', class: 'num', cell: (entry) => (this.#stats.get(entry.id) ? `${bytes(this.#stats.get(entry.id).networkIn)} / ${bytes(this.#stats.get(entry.id).networkOut)}` : '—') },
        { label: 'Running for', class: 'num', cell: (entry) => (entry.startedAt ? uptime(entry.startedAt) : '—') },
        { label: '', class: 'actions', cell: (entry) => menuButton(`More for ${entry.name}`, () => [{ label: 'Open in Docker', icon: 'container', run: () => this.app.openDocker('containers') }, { label: 'Logs', icon: 'log', run: () => this.app.openLogs({ kind: 'container', id: entry.id, name: entry.name }) }]) },
      ],
      running,
      { id: 'monitoring-containers', empty: 'No container is running.' },
    );
  }

  #services() {
    const rows = [
      ...this.data.executions.filter((entry) => LIVE.has(entry.state)).map((entry) => ({ name: entry.name, where: entry.projectName, state: entry.state === 'running' ? READY[entry.readiness] : entry.state, detail: entry.healthDetail, open: () => this.app.openExecution(entry.id) })),
      ...this.data.environments.flatMap((environment) => environment.status.components.filter((entry) => !entry.executionId && entry.state !== 'idle').map((entry) => ({ name: entry.name, where: environment.name, state: entry.state, detail: entry.detail, open: () => this.app.openEnvironment(environment.id) }))),
    ];
    return table(
      [
        { label: 'Service', class: 'lead', cell: (entry) => h('button', { type: 'button', class: 'link list-title', onClick: entry.open }, entry.name) },
        { label: 'Project or environment', cell: (entry) => entry.where ?? '—' },
        { label: 'Health', cell: (entry) => pill(entry.state) },
        { label: 'Last result', cell: (entry) => h('span', { class: 'ws-sub' }, entry.detail ?? '—') },
      ],
      rows,
      { empty: 'No service is running.' },
    );
  }

  #drawPorts() {
    if (!this.#body.querySelector('.ws-ports')) {
      delete this.#body.dataset.signature;
      draw(this.#body, 'ports', () => [h('div', { class: 'ws-inline ws-port-tools' }, this.#searchBox, h('label', { class: 'check' }, this.#onlyOwn, 'Only started here')), h('div', { class: 'ws-ports' })]);
    }
    const query = this.#search.value.trim().toLowerCase();
    const conflicts = this.#conflicts();
    const rows = (this.#ports ?? []).filter((entry) => (!this.#onlyOwn.checked || entry.managed) && [String(entry.port), entry.process, entry.owner, entry.container].some((value) => value?.toLowerCase().includes(query)));
    draw(this.#body.querySelector('.ws-ports'), [this.#ports === null, rows, [...conflicts]], () => (this.#ports ? [conflicts.size ? h('div', { class: 'banner warning' }, icon('alert'), h('span', { class: 'grow' }, `${plural(conflicts.size, 'port')} that your commands expect ${conflicts.size === 1 ? 'is' : 'are'} taken by another program: ${[...conflicts.keys()].join(', ')}. Starting those commands will fail until the port is free.`)) : null, table(
      [
        { label: 'Port', class: 'num', sort: (entry) => entry.port, cell: (entry) => h('strong', {}, String(entry.port)) },
        { label: 'Conflict', cell: (entry) => (conflicts.has(entry.port) ? h('span', { class: 'status red', title: `Expected by ${conflicts.get(entry.port).join(', ')}` }, icon('alert'), `Needed by ${conflicts.get(entry.port).join(', ')}`) : h('span', { class: 'ws-sub' }, '—')) },
        { label: 'Address', cell: (entry) => h('code', {}, entry.address) },
        { label: 'Process', cell: (entry) => `${entry.process ?? 'Not visible'}${entry.pid ? ` (${entry.pid})` : ''}` },
        { label: 'Belongs to', class: 'lead', cell: (entry) => this.#owner(entry) },
        { label: '', class: 'actions', cell: (entry) => this.#portAction(entry) },
      ],
      rows,
      { id: 'monitoring-ports', empty: 'No matching port is in use.' },
    )] : h('div', { class: 'ws-none' }, 'Reading the ports…')));
  }

  #conflicts() {
    const running = new Set(this.data.executions.filter((entry) => LIVE.has(entry.state)).map((entry) => entry.configurationId));
    const wanted = new Map();
    for (const configuration of this.data.configurations ?? []) {
      if (running.has(configuration.id)) continue;
      for (const port of configuration.expectedPorts ?? []) wanted.set(port, [...(wanted.get(port) ?? []), configuration.name]);
    }
    return new Map((this.#ports ?? []).filter((entry) => !entry.managed && wanted.has(entry.port)).map((entry) => [entry.port, wanted.get(entry.port)]));
  }

  #owner(entry) {
    if (entry.managed) return h('button', { type: 'button', class: 'link', onClick: () => this.app.openExecution(entry.executionId) }, entry.owner);
    if (entry.container) return `Container ${entry.container}`;
    return h('span', { class: 'ws-sub' }, 'Not started here');
  }

  #portAction(entry) {
    if (entry.managed) return button('Stop', { small: true, onClick: () => this.app.actions.stop(this.store.execution(entry.executionId)) });
    if (entry.container || !entry.pid) return null;
    return iconButton('stop', `End ${entry.process ?? 'the process'} on port ${entry.port}…`, async () => {
      const { ok } = await guarded('monitoring.releasePort', { port: entry.port, pid: entry.pid }, { confirmLabel: 'End process' });
      if (ok) await this.#loadPorts();
    }, { kind: 'ghost' });
  }
}
