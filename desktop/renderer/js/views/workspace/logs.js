import { button, h, icon } from '../../dom.js';
import { ws } from '../../workspace/api.js';
import { LogView } from '../../workspace/log-view.js';
import { LIVE } from '../../workspace/store.js';
import { clock, draw, searchInput, stamp } from '../../workspace/widgets.js';
import { pageHead, WorkspaceView } from '../../workspace/view.js';

const APPLICATION = { kind: 'application', id: 'git-workflow', name: 'Application events' };
const KINDS = { application: 'Prism', execution: 'Process', environment: 'Environment', container: 'Container', compose: 'Docker Compose', job: 'Docker task', terminal: 'Terminal, as it is now' };
const key = (source) => `${source.kind}/${source.id}`;

export class LogsView extends WorkspaceView {
  name = 'logs';
  headed = true;
  #source = APPLICATION;
  #containers = [];
  #compose = [];
  #sources;
  #filter;
  #log;
  #title;

  title() {
    return 'Logs';
  }

  open(source) {
    this.#source = source;
    if (this.mounted) this.update();
  }

  focusSearch() {
    this.#log?.focusSearch();
  }

  mount() {
    this.#filter = searchInput('Search sources', () => this.#drawSources());
    this.#sources = h('nav', { class: 'log-sources', 'aria-label': 'Log sources', 'data-scroll': 'sources' });
    this.#log = new LogView({ limit: this.data.settings.logs.bufferLines });
    this.#title = h('div', { class: 'log-title' });
    this.root.append(pageHead('logs', 'Read and search the output of everything you run'), h('div', { class: 'log-layout' }, h('aside', { class: 'log-side' }, this.#filter.node, this.#sources), h('section', { class: 'log-main' }, this.#title, this.#log.node)));
    this.every(() => 10_000, async () => {
      this.#compose = await ws('compose.list').catch(() => []);
      this.#containers = this.data.docker.available ? await ws('containers.list').catch(() => []) : [];
      if (this.mounted) this.#drawSources();
    });
  }

  unmounted() {
    this.#log?.close();
  }

  update() {
    this.#drawSources();
    this.#drawTitle();
    void this.#log.open(this.#source);
  }

  #drawTitle() {
    const source = this.#source;
    const origin = this.#origin(source);
    draw(this.#title, [source, origin?.label], () => [icon(this.#iconOf(source.kind)), h('h2', { class: 'ellipsis' }, source.name ?? 'Log'), h('span', { class: 'ws-sub grow ellipsis' }, [KINDS[source.kind], origin?.project].filter(Boolean).join(' · ')), origin ? button(origin.label, { small: true, iconName: 'arrowRight', onClick: origin.run }) : null]);
  }

  #origin({ kind, id }) {
    const { app } = this;
    const execution = kind === 'execution' ? this.store.execution(id) : null;
    if (execution) return { label: 'Open in Run Manager', project: execution.projectName, run: () => app.openExecution(id) };
    if (kind === 'environment' && this.data.environments.some((entry) => entry.id === id)) return { label: 'Open the environment', run: () => app.openEnvironment(id) };
    if (kind === 'container') return { label: 'Open the container', run: () => app.openContainer(id) };
    if (kind === 'compose') return { label: 'Open in Compose', project: this.store.project(this.#compose.find((entry) => entry.id === id.split('/')[0])?.projectId)?.name, run: () => app.openDocker('compose') };
    if (kind === 'job') return { label: 'Open Docker tasks', run: () => app.openDocker('jobs') };
    if (kind === 'terminal' && this.data.terminals.some((entry) => entry.id === id)) return { label: 'Open the terminal', run: () => app.openTerminal(id) };
    return null;
  }

  #iconOf(kind) {
    return { application: 'app', execution: 'circlePlay', environment: 'layers', container: 'container', compose: 'layers', job: 'hammer', terminal: 'terminal' }[kind] ?? 'log';
  }

  #groups() {
    const { executions, projects, environments, jobs, terminals } = this.data;
    const repeated = (entry) => executions.some((other) => other.id !== entry.id && other.name === entry.name && other.projectId === entry.projectId);
    const run = (entry) => ({ kind: 'execution', id: entry.id, name: entry.name, detail: LIVE.has(entry.state) ? 'running' : `${entry.state}, ${stamp(entry.startedAt)}`, live: LIVE.has(entry.state), failed: entry.state === 'failed', at: repeated(entry) ? entry.startedAt : null });
    const services = (compose) => [{ kind: 'compose', id: compose.id, name: `${compose.label}: all services`, detail: compose.composeFilePath }, ...compose.services.map((service) => ({ kind: 'compose', id: `${compose.id}/${service.name}`, name: service.name, detail: `Service of ${compose.label}` }))];
    const byProject = projects.map((project) => [project.name, [...executions.filter((entry) => entry.projectId === project.id).slice(0, 12).map(run), ...this.#compose.filter((entry) => entry.projectId === project.id).flatMap(services)]]);
    return [
      ['Prism', [{ ...APPLICATION, detail: 'Events and errors' }]],
      ...byProject,
      ['Other processes', executions.filter((entry) => !entry.projectId).slice(0, 12).map(run)],
      ['Environments', environments.map((entry) => ({ kind: 'environment', id: entry.id, name: entry.name, live: !['idle', 'stopped'].includes(entry.status.state), failed: entry.status.state === 'failed' }))],
      ['Containers', this.#containers.map((entry) => ({ kind: 'container', id: entry.id, name: entry.name, detail: entry.image, live: entry.state === 'running' }))],
      ['Docker Compose', this.#compose.filter((entry) => !this.store.project(entry.projectId)).flatMap(services)],
      ['Docker tasks', jobs.map((entry) => ({ kind: 'job', id: entry.id, name: entry.label, live: entry.state === 'running', failed: entry.state === 'failed' }))],
      ['Terminals', terminals.map((entry) => ({ kind: 'terminal', id: entry.id, name: entry.name, live: entry.status === 'active' }))],
    ].filter(([, sources]) => sources.length);
  }

  #sourceButton(source, current) {
    const active = key(source) === current;
    const mark = source.live ? h('span', { class: 'dot ok', title: 'Active' }) : null;
    return h('button', { type: 'button', class: `log-source ${active ? 'active' : ''}`, 'aria-current': active ? 'true' : null, dataset: { focus: key(source) }, title: source.detail ?? source.name, onClick: () => this.open(source) }, icon(this.#iconOf(source.kind)), h('span', { class: 'ellipsis grow' }, source.name), source.at ? h('time', { class: 'ws-sub tabular' }, clock(source.at)) : null, source.failed ? h('span', { class: 'status red' }, icon('circleX'), 'Failed') : mark);
  }

  #drawSources() {
    const query = this.#filter.input.value.trim().toLowerCase();
    const groups = this.#groups().map(([label, list]) => [label, list.filter((source) => !query || `${label} ${source.name} ${source.detail ?? ''}`.toLowerCase().includes(query))]).filter(([, list]) => list.length);
    const current = key(this.#source);
    draw(this.#sources, [groups, current], () => (groups.length ? groups.map(([label, list]) => h('div', { class: 'log-group' }, h('div', { class: 'ws-group' }, label), list.map((source) => this.#sourceButton(source, current)))) : h('div', { class: 'ws-none' }, 'No source matches.')));
  }
}
