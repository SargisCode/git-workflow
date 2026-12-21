import { button, h, icon, replace } from '../../dom.js';
import { plural, timeAgo } from '../../format.js';
import { dialog, drawer } from '../../ui.js';
import { attempt, guarded, ws } from '../../workspace/api.js';
import { check, choose, field, form, row, text } from '../../workspace/forms.js';
import { LogView, logPanel } from '../../workspace/log-view.js';
import { bytes, clock, draw, empty, facts, iconButton, menuButton, meter, panel, percent, pill, searchInput, stamp, table, tabs, uptime } from '../../workspace/widgets.js';
import { iconTile } from '../../modules.js';
import { pageHead, tabBar, WorkspaceView } from '../../workspace/view.js';

const TABS = [['containers', 'Containers'], ['images', 'Images'], ['volumes', 'Volumes'], ['networks', 'Networks'], ['compose', 'Compose'], ['jobs', 'Tasks']];
const LISTS = { containers: 'containers.list', images: 'images.list', volumes: 'volumes.list', networks: 'networks.list' };
const STOPPED_BY_SIGNAL = new Set([130, 137, 143]);
const CHANGES = /^(container|docker|job|compose)\./;

const portText = (port) => (port.hostPort ? `${port.hostPort} → ${port.containerPort}` : String(port.containerPort));
const created = (at) => (at ? h('span', { class: 'ws-sub nowrap', title: stamp(at) }, timeAgo(at / 1000)) : '—');
const usedBy = (containers) => (containers.length ? containers.map((entry) => entry.name).join(', ') : h('span', { class: 'ws-sub' }, 'Not used'));

export class DockerView extends WorkspaceView {
  name = 'docker';
  headed = true;
  #tab = 'containers';
  #only = '';
  #lists = {};
  #services = new Map();
  #stats = new Map();
  #usage = null;
  #error = null;
  #tabs;
  #status;
  #tiles;
  #body;
  #search;
  #searchBox;
  #timer = null;
  #loading = false;
  #again = false;

  title() {
    return 'Docker';
  }

  get tab() {
    return this.#tab;
  }

  home() {
    this.#tab = 'containers';
    this.#only = '';
  }

  inspect(id) {
    void this.#inspectContainer(id);
  }

  open(tab, only = '') {
    this.#tab = TABS.some(([id]) => id === tab) ? tab : 'containers';
    this.#only = only;
    this.app.routed?.();
    if (this.mounted) {
      this.update();
      void this.#load();
    }
  }

  mount() {
    this.#status = h('div');
    this.#tabs = h('div');
    this.#tiles = h('div');
    this.#body = h('div', { class: 'ws-docker-body', 'data-scroll': 'docker' });
    const search = searchInput('Filter by name', () => this.#draw());
    this.#search = search.input;
    this.#searchBox = search.node;
    this.root.append(pageHead('docker', 'Manage containers, images and more', button('Compose', { kind: 'primary', iconName: 'layers', onClick: () => this.open('compose') }), iconButton('refresh', 'Refresh Docker', () => this.#refresh(), { kind: '' })), tabBar(this.#tabs, this.#searchBox), this.#status, this.#tiles, this.#body);
    this.keep(this.store.onEvent((event) => {
      if (!CHANGES.test(event.type)) return;
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.mounted && void this.#load(), 250);
    }));
    this.keep(() => clearTimeout(this.#timer));
    this.every(() => this.data.settings?.docker.monitoringInterval ?? 10_000, () => this.#load());
    this.every(() => Math.max(4000, this.data.settings?.monitoring.interval ?? 4000), async () => {
      if (this.#tab !== 'containers' || !this.data.docker.available) return;
      const { containers } = await ws('docker.stats');
      this.#stats = new Map(containers.map((entry) => [entry.id, entry]));
      this.#draw();
    });
  }

  update() {
    const { docker, jobs } = this.data;
    const running = jobs.filter((job) => job.state === 'running').length;
    draw(this.#tabs, [this.#tab, running], () => tabs(TABS.map(([id, label]) => [id, label, id === 'jobs' ? running : 0]), this.#tab, (tab) => this.open(tab), 'Docker'));
    draw(this.#status, docker, () => this.#connection(docker));
    this.#draw();
  }

  #connection(docker) {
    if (docker.available) {
      return h('div', { class: 'ws-connection' }, pill('available', 'Connected'), h('span', { class: 'ws-sub' }, [docker.product, `Engine ${docker.engineVersion}`, docker.composeVersion ? `Compose ${docker.composeVersion}` : 'Compose is not installed', `Context ${docker.context}`, docker.enginePlatform].filter(Boolean).join(' · ')));
    }
    if (docker.status === 'connecting') return h('div', { class: 'ws-connection' }, pill('connecting'), h('span', { class: 'ws-sub' }, 'Looking for Docker…'));
    return h('div', { class: 'banner' }, icon('alert'), h('div', { class: 'grow' }, h('strong', {}, docker.message), docker.recovery?.length ? h('div', {}, docker.recovery.join(' ')) : null, docker.diagnostics ? h('pre', { class: 'ws-diagnostics selectable' }, docker.diagnostics) : null), button('Docker settings', { small: true, onClick: () => this.app.openSettings('docker') }), button('Try again', { small: true, kind: 'primary', onClick: () => this.#refresh() }));
  }

  async #refresh() {
    await attempt(() => ws('docker.status', { refresh: true }));
    await this.store.refresh();
    await this.#load();
  }

  async #load() {
    if (this.#loading) {
      this.#again = true;
      return;
    }
    this.#loading = true;
    const tab = this.#tab;
    try {
      if (tab === 'compose') await this.#loadCompose();
      if (this.data.docker.available) await this.#loadLists(tab);
      if (tab === 'images' && this.data.docker.available) this.#usage ??= await ws('docker.diskUsage').catch(() => null);
      this.#error = null;
    } catch (error) {
      this.#error = error.message;
    } finally {
      this.#loading = false;
    }
    if (!this.mounted) return;
    this.#draw();
    if (this.#again || tab !== this.#tab) {
      this.#again = false;
      await this.#load();
    }
  }

  async #loadLists(shown) {
    const loaded = await Promise.all(Object.entries(LISTS).map(async ([tab, operation]) => [tab, await ws(operation).catch((error) => {
      if (tab === shown) throw error;
      return this.#lists[tab];
    })]));
    for (const [tab, list] of loaded) this.#lists[tab] = list;
  }

  async #loadCompose() {
    this.#lists.compose = await ws('compose.list');
    if (!this.data.docker.available) return;
    await Promise.all(this.#lists.compose.filter((entry) => entry.exists).map(async (entry) => {
      const value = await ws('compose.services', { id: entry.id }).then((services) => ({ services }), (error) => ({ error: error.message }));
      this.#services.set(entry.id, value);
    }));
  }

  #filtered(list) {
    const query = this.#search.value.trim().toLowerCase();
    return (list ?? []).filter((entry) => !query || [entry.name, entry.image, entry.reference, entry.composeProject, entry.label].some((value) => value?.toLowerCase().includes(query)));
  }

  #draw() {
    const list = this.#lists[this.#tab];
    const { docker, jobs } = this.data;
    const live = this.#tab === 'containers' ? [...this.#stats] : null;
    this.#searchBox.hidden = this.#tab === 'jobs';
    this.#drawTiles();
    const services = this.#tab === 'compose' ? [...this.#services] : null;
    draw(this.#body, [this.#tab, this.#only, list, live, services, docker.available, this.#error, this.#search.value, this.#tab === 'jobs' ? jobs : null, this.#usage], () => {
      if (this.#tab === 'jobs') return this.#jobs(jobs);
      if (this.#tab !== 'compose' && !docker.available) return empty('container', 'Docker is not connected', 'Containers, images, volumes and networks appear here once Docker is running. Everything else in Prism keeps working.');
      if (this.#error) return h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, this.#error));
      if (!list) return h('div', { class: 'ws-none' }, 'Loading…');
      return { containers: () => this.#containers(list), compose: () => this.#compose(list), images: () => this.#images(list), volumes: () => this.#volumes(list), networks: () => this.#networks(list) }[this.#tab]();
    });
  }

  #act(container, action) {
    return attempt(() => ws(`containers.${action}`, { id: container.id })).then(() => this.#load());
  }

  #containerItems(container) {
    const running = container.state === 'running';
    const paused = container.state === 'paused';
    return [
      { label: 'Details', icon: 'info', run: () => this.#inspectContainer(container.id) },
      { label: 'Logs', icon: 'log', run: () => this.#inspectContainer(container.id, 'logs') },
      { label: 'Show in Logs', icon: 'arrowRight', run: () => this.app.openLogs({ kind: 'container', id: container.id, name: container.name }) },
      { label: 'Open a shell', icon: 'terminal', disabled: !running, run: () => this.app.actions.containerTerminal(container.id) },
      { label: 'Run a command…', icon: 'circlePlay', disabled: !running, run: () => this.#execute(`Run in ${container.name}`, (line) => ws('containers.execute', { id: container.id, line })) },
      { label: 'Copy ID', icon: 'copy', run: () => window.gitWorkflow.invoke('clipboard.writeText', { text: container.id }) },
      '-',
      running ? { label: 'Restart', icon: 'restart', run: () => this.#act(container, 'restart') } : null,
      running ? { label: 'Pause', icon: 'pause', run: () => this.#act(container, 'pause') } : null,
      running ? { label: 'Stop', icon: 'stop', run: () => this.#act(container, 'stop') } : null,
      paused ? { label: 'Resume', icon: 'play', run: () => this.#act(container, 'unpause') } : null,
      !running && !paused ? { label: 'Start', icon: 'play', run: () => this.#act(container, 'start') } : null,
      '-',
      { label: 'Remove…', icon: 'trash', danger: true, disabled: running || paused, title: running ? 'Stop it first' : null, run: () => guarded('containers.remove', { id: container.id }, { confirmLabel: 'Remove' }).then(() => this.#load()) },
      running || paused ? { label: 'Force remove…', icon: 'trash', danger: true, run: () => guarded('containers.remove', { id: container.id, force: true }, { confirmLabel: 'Force remove' }).then(() => this.#load()) } : null,
    ].filter(Boolean);
  }

  #containerActions(container) {
    const running = container.state === 'running';
    const paused = container.state === 'paused';
    return h('div', { class: 'ws-rowactions' },
      running ? [iconButton('restart', `Restart ${container.name}`, () => this.#act(container, 'restart')), iconButton('stop', `Stop ${container.name}`, () => this.#act(container, 'stop'))] : null,
      paused ? iconButton('play', `Resume ${container.name}`, () => this.#act(container, 'unpause')) : null,
      !running && !paused ? iconButton('play', `Start ${container.name}`, () => this.#act(container, 'start')) : null,
      iconButton('log', `Logs of ${container.name}`, () => this.#inspectContainer(container.id, 'logs')),
      menuButton(`More for ${container.name}`, () => this.#containerItems(container)));
  }

  #drawTiles() {
    const { containers, images, volumes, networks } = this.#lists;
    const available = this.data.docker.available && !this.#error;
    this.#tiles.hidden = !available;
    draw(this.#tiles, [available, this.#tab, this.#only, containers?.map((entry) => entry.state), images?.length, volumes?.length, networks?.length], () => {
      if (!available) return null;
      const running = containers?.filter((entry) => entry.state === 'running').length;
      const stopped = containers && containers.length - running;
      const tile = (tab, only, iconName, tone, label, value) => {
        const active = this.#tab === tab && this.#only === only && Boolean(only || tab !== 'containers');
        return h('button', { type: 'button', class: 'stat-tile', 'aria-pressed': String(active), title: only ? `Show only ${only} containers` : `Show ${label.toLowerCase()}`, dataset: { focus: `tile-${tab}-${only}` }, onClick: () => this.open(tab, active ? '' : only) }, iconTile(iconName, tone), h('span', { class: 'list-main' }, h('strong', { class: 'tabular' }, value ?? '—'), h('span', { class: 'ws-sub' }, label)));
      };
      return h('div', { class: 'stat-row' }, tile('containers', 'running', 'play', 'blue', 'Running', running), tile('containers', 'stopped', 'stop', 'slate', 'Stopped', stopped), tile('images', '', 'image', 'purple', 'Images', images?.length), tile('volumes', '', 'volume', 'green', 'Volumes', volumes?.length), tile('networks', '', 'network', 'sky', 'Networks', networks?.length));
    });
  }

  #unwell(list) {
    const unwell = list.filter((entry) => entry.health === 'unhealthy' || (entry.exitCode && !STOPPED_BY_SIGNAL.has(entry.exitCode)));
    if (!unwell.length) return null;
    return h('div', { class: 'banner warning' }, icon('alert'), h('span', { class: 'grow' }, `${plural(unwell.length, 'container')} failed or ${unwell.length === 1 ? 'is' : 'are'} unhealthy: ${unwell.map((entry) => entry.name).join(', ')}.`));
  }

  #composeGroup(entry, list) {
    if (!entry.composeProject) return { key: '', title: 'Not part of a Compose project' };
    const own = list.filter((item) => item.composeProject === entry.composeProject);
    const running = own.filter((item) => item.state === 'running').length;
    return { key: entry.composeProject, title: [entry.composeProject, h('span', { class: 'ws-sub' }, `Compose project, ${running} of ${own.length} running`)] };
  }

  #containers(list) {
    const composed = list.some((entry) => entry.composeProject);
    const shown = this.#filtered(list).filter((entry) => !this.#only || (entry.state === 'running') === (this.#only === 'running'));
    const rows = table(
      [
        { label: 'Name', class: 'lead', sort: (entry) => entry.name, cell: (entry) => h('div', { class: 'list-main' }, h('button', { type: 'button', class: 'link list-title', dataset: { focus: entry.id }, onClick: () => this.#inspectContainer(entry.id) }, entry.name), entry.composeProject ? h('span', { class: 'ws-sub ellipsis' }, `Service ${entry.composeService}`) : null) },
        { label: 'Image', sort: (entry) => entry.image, cell: (entry) => h('code', { class: 'ellipsis cell-clip', title: entry.image }, entry.image) },
        { label: 'Status', sort: (entry) => entry.state, cell: (entry) => pill(entry.health === 'unhealthy' ? 'unhealthy' : entry.state, entry.health === 'starting' ? 'Starting, health not known yet' : null) },
        { label: 'Ports', cell: (entry) => h('span', { class: 'ws-sub' }, [...new Set(entry.ports.filter((port) => port.hostPort).map(portText))].join(', ') || '—') },
        { label: 'Created', sort: (entry) => entry.createdAt ?? 0, cell: (entry) => created(entry.createdAt) },
        { label: 'Processor', class: 'num', sort: (entry) => this.#stats.get(entry.id)?.cpu ?? -1, cell: (entry) => percent(this.#stats.get(entry.id)?.cpu) },
        { label: 'Memory', class: 'num', sort: (entry) => this.#stats.get(entry.id)?.memory ?? -1, cell: (entry) => bytes(this.#stats.get(entry.id)?.memory) },
        { label: '', class: 'actions', cell: (entry) => this.#containerActions(entry) },
      ],
      shown,
      { id: 'docker-containers', empty: this.#search.value || this.#only ? 'No container matches the filter.' : 'No containers. Start one from a Compose project or with docker run.', context: (entry) => this.#containerItems(entry), group: composed ? (entry) => this.#composeGroup(entry, list) : null },
    );
    return [this.#unwell(list), rows];
  }

  async #inspectContainer(id, first = 'overview') {
    const { ok, value } = await attempt(() => ws('containers.inspect', { id }));
    if (!ok) return;
    let tab = first;
    let log = null;
    let timer = null;
    const strip = h('div');
    const body = h('div', { class: 'drawer-section' });
    const stop = () => {
      clearInterval(timer);
      timer = null;
      log?.close();
      log = null;
    };
    const show = (next) => {
      stop();
      tab = next;
      replace(strip, tabs([['overview', 'Overview'], ['logs', 'Logs'], ['inspect', 'Inspect'], ['stats', 'Stats'], ['terminal', 'Terminal']], tab, show, 'Container'));
      const build = { overview: () => this.#containerOverview(value), logs: () => {
        log = new LogView();
        void log.open({ kind: 'container', id, name: value.name });
        return log.node;
      }, inspect: () => this.#containerInspect(id, value), stats: () => {
        const node = h('div', { class: 'ws-stack' }, h('div', { class: 'ws-none' }, 'Measuring…'));
        const measure = async () => {
          const result = await ws('docker.stats').catch(() => null);
          const entry = result?.containers.find((item) => item.id === id || id.startsWith(item.id) || item.name === value.name);
          replace(node, entry ? [meter('Processor', entry.cpu, 'Share of one core times the cores in use'), meter('Memory', entry.memoryPercent, `${bytes(entry.memory)} of ${bytes(entry.memoryLimit)}`), facts([['Network in / out', `${bytes(entry.networkIn)} / ${bytes(entry.networkOut)}`], ['Disk read / write', `${bytes(entry.blockRead)} / ${bytes(entry.blockWrite)}`], ['Processes', String(entry.processes)], ['Measured', clock(result.measuredAt)]])] : h('div', { class: 'ws-none' }, value.state === 'running' ? 'No measurement yet.' : 'Statistics are only measured while the container runs.'));
        };
        void measure();
        if (value.state === 'running') timer = setInterval(measure, Math.max(3000, this.data.settings?.monitoring.interval ?? 3000));
        return node;
      }, terminal: () => this.#containerShell(value) }[tab];
      replace(body, build());
    };
    const running = value.state === 'running';
    drawer({
      title: value.name,
      subtitle: value.image,
      status: pill(value.health === 'unhealthy' ? 'unhealthy' : value.state),
      actions: [
        running ? button('Restart', { small: true, iconName: 'restart', busy: true, onClick: () => this.#act(value, 'restart') }) : null,
        running ? button('Stop', { small: true, iconName: 'stop', busy: true, onClick: () => this.#act(value, 'stop') }) : button('Start', { small: true, iconName: 'play', busy: true, disabled: value.state === 'paused', onClick: () => this.#act(value, 'start') }),
        menuButton(`More for ${value.name}`, () => this.#containerItems(value).filter((item) => item === '-' || !['Details', 'Logs'].includes(item.label))),
      ],
      body: [strip, body],
      onClose: stop,
    });
    show(first);
  }

  #containerOverview(value) {
    return [
      value.error ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, value.error)) : null,
      value.oomKilled ? h('div', { class: 'banner warning' }, icon('alert'), h('span', { class: 'grow' }, 'The container ran out of memory and was stopped.')) : null,
      facts([['Image', value.image], ['ID', h('code', {}, value.shortId)], ['Created', stamp(value.createdAt)], value.startedAt ? ['Started', stamp(value.startedAt)] : ['Ended', value.finishedAt ? stamp(value.finishedAt) : null], value.startedAt ? ['Running for', uptime(value.startedAt)] : ['Exit code', value.exitCode == null ? null : String(value.exitCode)], ['Health', value.health], ['Restart policy', value.restartPolicy], ['Command', [...value.entrypoint, ...value.command].join(' ') || null], ['Ports', value.ports.map((port) => `${portText(port)}/${port.protocol}`).join(', ') || null], ['Networks', value.networkDetails.map((network) => `${network.name}${network.ipAddress ? ` (${network.ipAddress})` : ''}`).join(', ') || null], value.composeProject ? ['Compose', `${value.composeProject}, service ${value.composeService}`] : null]),
      value.healthLog.length ? h('div', { class: 'ws-stack' }, h('h3', { class: 'section-title' }, 'Latest health checks'), value.healthLog.map((entry) => h('pre', { class: 'ws-diagnostics selectable' }, `${clock(entry.at)}  code ${entry.exitCode}\n${entry.output}`))) : null,
    ];
  }

  #containerInspect(id, value) {
    const variables = value.environment.map((entry) => {
      const shown = h('span', { class: 'selectable' }, entry.value);
      return h('div', { class: 'ws-row' }, h('code', {}, entry.name), h('code', { class: 'grow ellipsis' }, shown), entry.masked ? iconButton('eye', `Show ${entry.name}`, async () => {
        const revealed = await attempt(() => ws('containers.reveal', { id, name: entry.name }));
        if (revealed.ok) shown.textContent = revealed.value;
      }) : null);
    });
    return [
      facts([['Full ID', h('code', {}, value.id)], ['Working folder', value.workingDirectory], ['User', value.user], ['Host name', value.hostname], ['Platform', value.platform], ['Terminal', value.tty ? 'Yes' : 'No']]),
      panel(plural(variables.length, 'environment variable'), 'settings', null, variables.length ? variables : h('div', { class: 'ws-none' }, 'None.')),
      panel(plural(value.mounts.length, 'mount'), 'volume', null, value.mounts.length ? value.mounts.map((mount) => h('div', { class: 'ws-row' }, h('span', { class: 'tag' }, mount.type), h('code', { class: 'grow ellipsis selectable', title: mount.source }, `${mount.name ?? mount.source} → ${mount.destination}`), mount.readOnly ? h('span', { class: 'ws-sub' }, 'read only') : null)) : h('div', { class: 'ws-none' }, 'None.')),
      panel(plural(value.labels.length, 'label'), 'tag', null, value.labels.length ? value.labels.map((label) => h('div', { class: 'ws-row' }, h('code', { class: 'ellipsis' }, label.name), h('code', { class: 'grow ellipsis selectable ws-sub', title: label.value }, label.value))) : h('div', { class: 'ws-none' }, 'None.')),
    ];
  }

  #containerShell(value) {
    const running = value.state === 'running';
    return empty('terminal', running ? 'Open a shell in this container' : 'The container is not running', running ? 'The shell opens as a tab in Terminal, where it keeps running while you work elsewhere.' : 'Start the container to open a shell or run a command in it.', running ? button('Open a shell', { kind: 'primary', iconName: 'terminal', onClick: () => this.app.actions.containerTerminal(value.id) }) : null, running ? button('Run a command…', { iconName: 'circlePlay', onClick: () => this.#execute(`Run in ${value.name}`, (line) => ws('containers.execute', { id: value.id, line })) }) : null);
  }

  async #execute(title, start) {
    const line = text('', { class: 'mono', placeholder: 'ls -la' });
    const job = await form({ title, size: null, confirmLabel: 'Run', body: field('Command', line, 'Runs without a shell. For pipes, use: sh -c "…"'), submit: () => start(line.value) });
    if (job) await showLog({ kind: 'job', id: job.id, name: job.label });
  }

  #compose(list) {
    const entries = this.#filtered(list);
    if (!entries.length) return empty('layers', 'No Compose projects', 'Add a project whose folder contains compose.yml or docker-compose.yml.', button('Add project', { onClick: () => this.app.command('register-project') }));
    return entries.map((entry) => this.#composeCard(entry));
  }

  #composeCard(entry) {
    const { available } = this.data.docker;
    const known = this.#services.get(entry.id);
    const services = known?.services ?? entry.services;
    const run = async (action, names = []) => {
      const { ok, value } = await attempt(() => ws('compose.run', { id: entry.id, action, services: names }));
      if (ok && ['build', 'pull', 'recreate'].includes(action)) await showLog({ kind: 'job', id: value.id, name: value.label });
    };
    const up = services.some((service) => ['running', 'partial', 'unhealthy'].includes(service.state));
    return h(
      'section',
      { class: 'card ws-panel' },
      h('div', { class: 'card-head' }, h('div', { class: 'list-main' }, h('span', { class: 'ws-panel-title' }, icon('container'), entry.label), h('span', { class: 'ws-sub' }, `${entry.projectLabel}, ${entry.composeFilePath}`)), h('div', { class: 'ws-actions' }, up ? [button('Stop', { small: true, iconName: 'stop', disabled: !available, onClick: () => run('stop') }), button('Restart', { small: true, iconName: 'restart', disabled: !available, onClick: () => run('restart') })] : button('Start', { small: true, kind: 'primary', iconName: 'play', disabled: !available || !entry.exists || Boolean(entry.problem), onClick: () => run('up') }), button('Log', { small: true, iconName: 'log', disabled: !available, onClick: () => showLog({ kind: 'compose', id: entry.id, name: entry.label }) }), menuButton(`More for ${entry.label}`, () => [
        { label: 'Build', icon: 'layers', disabled: !available, run: () => run('build') },
        { label: 'Pull images', icon: 'pull', disabled: !available, run: () => run('pull') },
        { label: 'Create again', icon: 'restart', disabled: !available, title: 'Replaces the containers. Volumes are kept.', run: () => run('recreate') },
        { label: 'Check the file', icon: 'check', disabled: !available, run: () => this.#validate(entry) },
        { label: 'Show the resolved configuration', icon: 'eye', disabled: !available, run: () => this.#configuration(entry) },
        { label: 'Project name and profiles…', icon: 'edit', run: () => this.#composeSettings(entry) },
        '-',
        { label: 'Take down…', icon: 'trash', danger: true, disabled: !available, run: () => guarded('compose.down', { id: entry.id }, { confirmLabel: 'Take down' }) },
      ]))),
      entry.exists ? null : h('div', { class: 'banner error' }, 'The Compose file no longer exists.'),
      entry.problem || known?.error ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, entry.problem ?? known.error)) : null,
      entry.profiles.length ? h('div', { class: 'ws-tags pad' }, h('span', { class: 'ws-sub' }, 'Profiles'), entry.profiles.map((profile) => h('span', { class: `tag ${entry.activeProfiles.includes(profile) ? 'accent' : ''}` }, profile))) : null,
      h('div', { class: 'ws-panel-body' }, services.map((service) => this.#service(entry, service, run))),
    );
  }

  #service(entry, service, run) {
    const containers = service.containers ?? [];
    const running = containers.find((container) => container.state === 'running');
    const { available } = this.data.docker;
    const ports = [...new Set(containers.flatMap((container) => container.ports).map(portText))];
    return h('div', { class: 'ws-row' }, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, service.name), h('span', { class: 'ws-sub ellipsis' }, [service.image ?? (service.build ? 'Built here' : null), service.dependsOn.length ? `after ${service.dependsOn.map((item) => item.service).join(', ')}` : null, ports.join(', ')].filter(Boolean).join('; '))), service.state ? pill(service.state) : null, running ? iconButton('stop', `Stop ${service.name}`, () => run('stop', [service.name])) : iconButton('play', `Start ${service.name}`, () => run('up', [service.name]), { disabled: !available }), menuButton(`More for ${service.name}`, () => [
      { label: 'Log', icon: 'log', disabled: !containers.length, run: () => showLog({ kind: 'compose', id: `${entry.id}/${service.name}`, name: service.name }) },
      { label: 'Restart', icon: 'restart', disabled: !running, run: () => run('restart', [service.name]) },
      { label: 'Open a shell', icon: 'terminal', disabled: !running, run: () => this.app.actions.containerTerminal(running.id) },
      { label: 'Run a command…', icon: 'play', disabled: !running, run: () => this.#execute(`Run in ${service.name}`, (line) => ws('compose.execute', { id: entry.id, service: service.name, line })) },
      { label: 'Build', icon: 'layers', disabled: !available || !service.build, run: () => run('build', [service.name]) },
      { label: 'Create again', icon: 'refresh', disabled: !available, run: () => run('recreate', [service.name]) },
    ]));
  }

  async #validate(entry) {
    const { ok, value } = await attempt(() => ws('compose.validate', { id: entry.id }));
    if (!ok) return;
    await dialog({ title: value.valid ? 'The Compose file is valid' : 'The Compose file has problems', body: value.valid ? h('p', {}, 'Docker Compose accepts it.') : h('pre', { class: 'ws-diagnostics selectable' }, value.problems.join('\n')), actions: [{ label: 'Close', primary: true, value: () => null }] });
  }

  async #configuration(entry) {
    const { ok, value } = await attempt(() => ws('compose.configuration', { id: entry.id }));
    if (ok) await dialog({ title: `${entry.label}, as Compose reads it`, description: 'Values whose names look like secrets are hidden. A password under another name, or inside a command, is still shown.', size: 'wide', initialFocus: null, body: h('pre', { class: 'ws-diagnostics selectable tall' }, value), actions: [{ label: 'Close', primary: true, value: () => null }] });
  }

  async #composeSettings(entry) {
    const name = text(entry.projectName ?? '', { placeholder: entry.label });
    const boxes = entry.profiles.map((profile) => [profile, check(entry.activeProfiles.includes(profile), profile)]);
    await form({ title: entry.label, size: null, body: [field('Compose project name', name, 'Leave it empty to use the name from the file or folder. Containers created under another name are then no longer listed here.'), boxes.length ? h('div', { class: 'field' }, 'Active profiles', boxes.map(([, box]) => box.node)) : null], submit: () => ws('compose.update', { id: entry.id, projectName: name.value.trim() || null, activeProfiles: boxes.filter(([, box]) => box.input.checked).map(([profile]) => profile) }) });
    await this.#load();
  }

  #images(list) {
    const scope = this.data.settings.docker.pruneScope;
    return [
      h('div', { class: 'ws-actions start' }, button('Pull…', { small: true, iconName: 'pull', onClick: () => this.#pull() }), button('Build…', { small: true, iconName: 'layers', disabled: !this.data.projects.length, onClick: () => this.#build() }), button(scope === 'unused' ? 'Remove unused…' : 'Remove dangling…', { small: true, kind: 'ghost danger', onClick: () => guarded('images.prune', { scope }, { confirmLabel: 'Remove' }) }), this.#usage ? h('span', { class: 'ws-sub' }, this.#usage.map((entry) => `${entry.type} ${entry.size}`).join(', ')) : null),
      table(
        [
          { label: 'Repository', class: 'lead', sort: (entry) => entry.repository ?? '~', cell: (entry) => h('button', { type: 'button', class: 'link list-title', onClick: () => this.#inspectImage(entry) }, entry.repository ?? h('span', { class: 'ws-sub' }, 'No name')) },
          { label: 'Tag', sort: (entry) => entry.tag ?? '', cell: (entry) => (entry.tag ? h('span', { class: 'tag' }, entry.tag) : '—') },
          { label: 'ID', cell: (entry) => h('code', { class: 'ws-sub' }, entry.shortId) },
          { label: 'Size', class: 'num', sort: (entry) => entry.size ?? 0, cell: (entry) => entry.sizeLabel },
          { label: 'Created', sort: (entry) => entry.createdAt ?? 0, cell: (entry) => created(entry.createdAt) },
          { label: 'Used by', cell: (entry) => usedBy(entry.containers) },
          { label: '', class: 'actions', cell: (entry) => iconButton('trash', `Remove ${entry.reference}`, () => guarded('images.remove', { id: entry.dangling ? entry.id : entry.reference }, { confirmLabel: 'Remove' }).then(() => this.#load()), { kind: 'ghost danger', disabled: entry.containers.length > 0, title: entry.containers.length ? 'In use by a container' : null }) },
        ],
        this.#filtered(list),
        { id: 'docker-images', empty: 'No images.', context: (entry) => [{ label: 'Details', icon: 'info', run: () => this.#inspectImage(entry) }, { label: 'Copy name', icon: 'copy', run: () => window.gitWorkflow.invoke('clipboard.writeText', { text: entry.reference }) }, '-', { label: 'Remove…', icon: 'trash', danger: true, disabled: entry.containers.length > 0, run: () => guarded('images.remove', { id: entry.dangling ? entry.id : entry.reference }, { confirmLabel: 'Remove' }).then(() => this.#load()) }] },
      ),
    ];
  }

  async #inspectImage(image) {
    const { ok, value } = await attempt(() => ws('images.inspect', { id: image.dangling ? image.id : image.reference }));
    if (ok) await dialog({ title: image.reference, size: 'wide', initialFocus: null, body: [facts([['Tags', value.tags.join(', ') || null], ['Created', stamp(value.createdAt)], ['Size', bytes(value.size)], ['Platform', value.platform], ['Entrypoint', value.entrypoint.join(' ') || null], ['Command', value.command.join(' ') || null], ['Ports', value.ports.join(', ') || null], ['Layers', String(value.layers)]]), h('details', {}, h('summary', {}, 'History'), h('pre', { class: 'ws-diagnostics selectable' }, value.history.map((entry) => `${entry.size.padStart(8)}  ${entry.createdBy}`).join('\n')))], actions: [{ label: 'Close', primary: true, value: () => null }] });
  }

  async #pull() {
    const name = text('', { placeholder: 'redis:7' });
    const job = await form({ title: 'Pull an image', size: null, confirmLabel: 'Pull', body: field('Image', name), submit: () => ws('images.pull', { name: name.value.trim() }) });
    if (job) await showLog({ kind: 'job', id: job.id, name: job.label });
  }

  async #build() {
    const project = choose(this.data.projects.map((entry) => [entry.id, entry.name]), this.data.projects[0]?.id);
    const directory = text('', { placeholder: 'Project folder' });
    const file = text('', { placeholder: 'Dockerfile' });
    const tag = text('', { placeholder: 'shop-api:dev' });
    const args = h('textarea', { rows: '2', class: 'mono', placeholder: 'NODE_ENV=development' });
    const noCache = check(false, 'Build without the cache');
    const job = await form({ title: 'Build an image', confirmLabel: 'Build', body: [row(field('Project', project), field('Folder', directory)), row(field('Dockerfile', file), field('Tag', tag)), field('Build arguments, one per line', args, 'They are visible in the history of the image. Do not use them for secrets.'), noCache.node], submit: () => ws('images.build', { projectId: project.value, directory: directory.value.trim(), dockerfile: file.value.trim() || null, tag: tag.value.trim(), buildArguments: args.value.split('\n').map((line) => line.trim()).filter(Boolean), noCache: noCache.input.checked }) });
    if (job) await showLog({ kind: 'job', id: job.id, name: job.label });
  }

  #volumes(list) {
    return [
      h('div', { class: 'ws-actions start' }, button('New volume…', { small: true, iconName: 'plus', onClick: async () => {
        const name = text('', { placeholder: 'shop-data' });
        await form({ title: 'New volume', size: null, confirmLabel: 'Create', body: field('Name', name), submit: () => ws('volumes.create', { name: name.value.trim() }) });
        await this.#load();
      } })),
      table(
        [
          { label: 'Name', class: 'lead', sort: (entry) => entry.name, cell: (entry) => h('div', { class: 'list-main' }, h('button', { type: 'button', class: 'link list-title', onClick: () => this.#inspectVolume(entry) }, entry.anonymous ? `${entry.name.slice(0, 12)}… (no name)` : entry.name), entry.composeProject ? h('span', { class: 'ws-sub' }, `Compose: ${entry.composeProject}`) : null) },
          { label: 'Driver', sort: (entry) => entry.driver, cell: (entry) => entry.driver },
          { label: 'Mount point', cell: (entry) => h('code', { class: 'ws-sub ellipsis cell-clip selectable', title: entry.mountpoint }, entry.mountpoint ?? '—') },
          { label: 'Containers', sort: (entry) => entry.containers.length, cell: (entry) => usedBy(entry.containers) },
          { label: '', class: 'actions', cell: (entry) => iconButton('trash', `Delete ${entry.name}`, () => guarded('volumes.remove', { name: entry.name }, { confirmLabel: 'Delete data' }).then(() => this.#load()), { kind: 'ghost danger', disabled: !entry.unused, title: entry.unused ? null : 'In use by a container' }) },
        ],
        this.#filtered(list),
        { id: 'docker-volumes', empty: 'No volumes.', context: (entry) => [{ label: 'Details', icon: 'info', run: () => this.#inspectVolume(entry) }, { label: 'Copy name', icon: 'copy', run: () => window.gitWorkflow.invoke('clipboard.writeText', { text: entry.name }) }, '-', { label: 'Delete…', icon: 'trash', danger: true, disabled: !entry.unused, run: () => guarded('volumes.remove', { name: entry.name }, { confirmLabel: 'Delete data' }).then(() => this.#load()) }] },
      ),
    ];
  }

  async #inspectVolume(volume) {
    const { ok, value } = await attempt(() => ws('volumes.inspect', { name: volume.name }));
    if (ok) await dialog({ title: volume.name, initialFocus: null, body: facts([['Driver', value.driver], ['Created', stamp(value.createdAt)], ['Stored at', value.mountpoint], ['Compose project', value.composeProject], ['Used by', value.containers.map((entry) => entry.name).join(', ') || 'Nothing']]), actions: [{ label: 'Close', primary: true, value: () => null }] });
  }

  #networks(list) {
    return [
      h('div', { class: 'ws-actions start' }, button('New network…', { small: true, iconName: 'plus', onClick: () => this.#createNetwork() })),
      table(
        [
          { label: 'Name', class: 'lead', sort: (entry) => entry.name, cell: (entry) => h('div', { class: 'list-main' }, h('button', { type: 'button', class: 'link list-title', onClick: () => this.#inspectNetwork(entry) }, entry.name), entry.builtIn ? h('span', { class: 'ws-sub' }, 'Built into Docker') : null) },
          { label: 'Driver', sort: (entry) => entry.driver, cell: (entry) => entry.driver },
          { label: 'Scope', sort: (entry) => entry.scope, cell: (entry) => entry.scope ?? '—' },
          { label: 'Access', cell: (entry) => (entry.internal ? h('span', { class: 'tag' }, 'Internal') : h('span', { class: 'ws-sub' }, 'Outside allowed')) },
          { label: 'Containers', sort: (entry) => entry.containers.length, cell: (entry) => usedBy(entry.containers) },
          { label: '', class: 'actions', cell: (entry) => iconButton('trash', `Remove ${entry.name}`, () => guarded('networks.remove', { id: entry.id }, { confirmLabel: 'Remove' }).then(() => this.#load()), { kind: 'ghost danger', disabled: entry.builtIn, title: entry.builtIn ? 'Built into Docker' : null }) },
        ],
        this.#filtered(list),
        { id: 'docker-networks', empty: 'No networks.', context: (entry) => [{ label: 'Details', icon: 'info', run: () => this.#inspectNetwork(entry) }, '-', { label: 'Remove…', icon: 'trash', danger: true, disabled: entry.builtIn, run: () => guarded('networks.remove', { id: entry.id }, { confirmLabel: 'Remove' }).then(() => this.#load()) }] },
      ),
    ];
  }

  async #createNetwork() {
    const name = text('', { placeholder: 'shop' });
    const subnet = text('', { placeholder: 'Chosen by Docker' });
    const internal = check(false, 'No access to the outside');
    await form({ title: 'New network', size: null, confirmLabel: 'Create', body: [field('Name', name), field('Subnet', subnet), internal.node], submit: () => ws('networks.create', { name: name.value.trim(), subnet: subnet.value.trim() || null, internal: internal.input.checked }) });
    await this.#load();
  }

  async #inspectNetwork(network) {
    const { ok, value } = await attempt(() => ws('networks.inspect', { id: network.id }));
    if (!ok) return;
    const containers = (await attempt(() => ws('containers.list'))).value ?? [];
    const body = h('div', { class: 'ws-stack' });
    const drawBody = (current) => {
      const free = containers.filter((entry) => !current.containers.some((item) => item.id === entry.id));
      const change = async (operation, containerId) => {
        const result = await attempt(() => ws(operation, { id: network.id, containerId }));
        if (result.ok) drawBody(result.value);
      };
      const picker = choose([['', 'Choose a container…'], ...free.map((entry) => [entry.id, entry.name])], '');
      replace(body, facts([['Driver', current.driver], ['Scope', current.scope], ['Created', stamp(current.createdAt)], ['Subnets', current.subnets.map((entry) => entry.subnet).filter(Boolean).join(', ') || null], ['Internal', current.internal ? 'Yes' : 'No']]), h('div', { class: 'ws-panel-title' }, 'Containers'), current.containers.length ? current.containers.map((entry) => h('div', { class: 'ws-row' }, h('span', { class: 'grow' }, entry.name), h('code', {}, entry.ipv4 ?? ''), button('Disconnect', { small: true, onClick: () => change('networks.disconnect', entry.id) }))) : h('div', { class: 'ws-none' }, 'No running container is connected.'), network.builtIn ? null : h('div', { class: 'ws-inline' }, picker, button('Connect', { small: true, onClick: () => picker.value && change('networks.connect', picker.value) })));
    };
    drawBody(value);
    await dialog({ title: network.name, initialFocus: null, body, actions: [{ label: 'Close', primary: true, value: () => null }] });
    await this.#load();
  }

  #jobs(jobs) {
    return table(
      [
        { label: 'Task', class: 'lead', cell: (entry) => h('button', { type: 'button', class: 'link list-title', onClick: () => showLog({ kind: 'job', id: entry.id, name: entry.label }) }, entry.label) },
        { label: 'State', cell: (entry) => pill(entry.state) },
        { label: 'Started', cell: (entry) => clock(entry.startedAt) },
        { label: '', class: 'actions', cell: (entry) => (entry.state === 'running' ? button('Cancel', { small: true, onClick: () => attempt(() => ws('jobs.cancel', { id: entry.id })) }) : null) },
      ],
      jobs,
      { empty: 'Builds, pulls and Compose commands appear here.' },
    );
  }
}

export async function showLog(source) {
  const { view, node } = logPanel(source);
  await dialog({ title: source.name, size: 'wide ws-log-dialog', initialFocus: null, body: node, actions: [...(source.kind === 'job' ? [{ label: 'Cancel task', value: () => attempt(() => ws('jobs.cancel', { id: source.id })).then(() => undefined) }] : []), { label: 'Close', primary: true, value: () => null }] });
  view.close();
}
