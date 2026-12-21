import { button, h, icon } from '../../dom.js';
import { plural, timeAgo } from '../../format.js';
import { toast } from '../../ui.js';
import { attempt, guarded, ws } from '../../workspace/api.js';
import { editConfiguration } from '../../workspace/configuration-editor.js';
import { changeCount, changeText, syncText } from '../../workspace/git-states.js';
import { LogView } from '../../workspace/log-view.js';
import { editProject, registerProject, rescanProject } from '../../workspace/project-dialogs.js';
import { LIVE } from '../../workspace/store.js';
import { draw, empty, executionPill, facts, iconButton, menu, menuButton, onContextMenu, panel, pill, searchInput, segmented, stamp, tabs, uptime } from '../../workspace/widgets.js';
import { pageBar, pageHead, WorkspaceView } from '../../workspace/view.js';
import { projectIcon } from './overview.js';

const SORTS = { name: (a, b) => a.name.localeCompare(b.name), registered: (a, b) => b.createdAt - a.createdAt, activity: (a, b) => b.lastActivityAt - a.lastActivityAt };
const TABS = [['overview', 'Overview'], ['run', 'Run'], ['services', 'Services'], ['git', 'Git'], ['logs', 'Logs']];
const SERVICES = /^(container|docker|compose|job)\./;
const UP = new Set(['running', 'partial', 'unhealthy']);
const PROBLEMS = new Set(['failed', 'partial', 'unavailable']);
const SHOWN_TECHNOLOGIES = 6;
const technologies = (project) => project.metadata.technologies ?? [];
const sourceKey = (source) => `${source.kind}/${source.id}`;

export class ProjectsView extends WorkspaceView {
  name = 'projects';
  selected = null;
  #tab = 'overview';
  #chip = '';
  #compose = [];
  #services = new Map();
  #source = null;
  #timer = null;
  #home;
  #chips;
  #list;
  #empty;
  #layout;
  #head;
  #tabs;
  #body;
  #logBox;
  #logBar;
  #log;
  #search;
  #filter;
  #sort;

  title() {
    return this.store.project(this.selected)?.name ?? 'Projects';
  }

  get headed() {
    return !this.store.project(this.selected);
  }

  home() {
    this.selected = null;
  }

  trail() {
    return this.store.project(this.selected) ? [{ label: 'Projects', run: () => this.app.show('projects') }] : [];
  }

  open(id, tab = this.#tab) {
    if (this.selected !== id) this.#source = null;
    this.selected = id;
    this.#tab = tab;
    if (!this.mounted) return;
    this.update();
    void this.#loadServices();
  }

  mount() {
const search = searchInput('Search projects', () => this.update());
    this.#search = search.input;
    this.#filter = h('select', { 'aria-label': 'Show', onChange: () => this.update() }, [['', 'All projects'], ['favorites', 'Favorites'], ['running', 'Running'], ['problems', 'With problems']].map(([value, label]) => h('option', { value }, label)));
    this.#sort = h('select', { 'aria-label': 'Sort by', onChange: () => ws('settings.update', { category: 'projects', changes: { sort: this.#sort.value } }) }, [['activity', 'Recently used'], ['name', 'Name'], ['registered', 'Newest first']].map(([value, label]) => h('option', { value, selected: this.data.settings.projects.sort === value }, label)));
    this.#chips = h('div', { class: 'chip-row', role: 'group', 'aria-label': 'Technology or tag' });
    this.#list = h('div');
    this.#home = h('div', { class: 'projects-home' }, pageHead('projects', 'Manage your development projects', button('Add project', { kind: 'primary', iconName: 'plus', onClick: () => registerProject(this.app) })), h('div', { class: 'filter-bar' }, this.#chips, h('span', { class: 'grow' }), search.node, this.#filter, this.#sort), this.#list);
    this.#head = h('div');
    this.#tabs = h('div');
    this.#body = h('div', { class: 'hub-body', 'data-scroll': 'project' });
    this.#log = new LogView({ limit: this.data.settings.logs.bufferLines });
    this.#logBar = h('div');
    this.#logBox = h('div', { class: 'hub-logs' }, this.#logBar, this.#log.node);
    this.#empty = h('div', { class: 'hub-empty' }, empty('folder', 'No projects yet', 'Add a folder to see its commands, services, Git state and logs in one place. Prism only reads it; nothing is run until you start it.', button('Add project', { kind: 'primary', iconName: 'plus', onClick: () => registerProject(this.app) })));
    this.#layout = h('div', { class: 'ws-detail hub' }, this.#head, this.#tabs, this.#body, this.#logBox);
    this.root.append(this.#empty, this.#home, this.#layout);
    this.every(() => 30_000, () => this.#loadGit(true));
    this.every(() => 15_000, () => this.#loadServices());
    this.keep(this.store.onEvent((event) => {
      if (!SERVICES.test(event.type)) return;
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.mounted && void this.#loadServices(), 300);
    }));
    this.keep(() => clearTimeout(this.#timer));
  }

  unmounted() {
    this.#log?.close();
  }

  async reload() {
    await Promise.all([this.#loadGit(true), this.#loadServices()]);
  }

  update() {
    const { projects } = this.data;
    const project = this.store.project(this.selected);
    if (!project) this.selected = null;
    this.#empty.hidden = projects.length > 0;
    this.#home.hidden = !projects.length || Boolean(project);
    this.#layout.hidden = !project;
    if (project) this.#drawDetail();
    else if (projects.length) this.#drawHome();
    this.app.retitle();
  }

  #drawHome() {
    const { projects } = this.data;
    const visible = this.#visible();
    const layout = localStorage.getItem('projects.layout') === 'list' ? 'list' : 'grid';
    void this.#log.open(null);
    draw(this.#chips, [this.#chip, layout, projects.map((project) => [technologies(project), project.tags])], () => [
      this.#chipButton('', 'All', projects.length),
      this.#chipChoices().map(([name, count]) => this.#chipButton(name, name, count)),
    ]);
    draw(this.#list, [visible, layout], () => [
      h('div', { class: 'list-tools' }, h('span', { class: 'ws-sub' }, plural(visible.length, 'project')), segmented([['grid', 'Cards', 'grid'], ['list', 'List', 'list']], layout, (value) => {
        localStorage.setItem('projects.layout', value);
        this.update();
      }, 'Layout')),
      visible.length ? h('div', { class: `project-cards ${layout}` }, visible.map((project) => this.#card(project))) : h('div', { class: 'ws-none boxed' }, 'No project matches.'),
    ]);
  }

  #chipChoices() {
    const counts = new Map();
    const count = (name) => counts.set(name, (counts.get(name) ?? 0) + 1);
    for (const project of this.data.projects) for (const name of new Set([...technologies(project), ...project.tags])) count(name);
    if (this.#chip && !counts.has(this.#chip)) this.#chip = '';
    const ranked = [...counts].sort(([a, first], [b, second]) => second - first || a.localeCompare(b));
    const tags = new Set(this.data.projects.flatMap((project) => project.tags));
    return [...ranked.filter(([name]) => !tags.has(name)).slice(0, SHOWN_TECHNOLOGIES), ...ranked.filter(([name]) => tags.has(name))];
  }

  #chipButton(value, label, count) {
    return h('button', { type: 'button', class: 'chip', 'aria-pressed': String(value === this.#chip), dataset: { focus: `chip-${value}` }, onClick: () => {
      this.#chip = value;
      this.update();
    } }, label, h('span', { class: 'tabular' }, `(${count})`));
  }

  #visible() {
    const query = this.#search?.value.trim().toLowerCase() ?? '';
    const filter = { favorites: (project) => project.isFavorite, running: (project) => project.running > 0, problems: (project) => PROBLEMS.has(project.state) }[this.#filter?.value] ?? (() => true);
    const matches = (project) => [project.name, project.path, project.description, ...project.tags, ...technologies(project)].some((value) => value?.toLowerCase().includes(query));
    const chosen = (project) => !this.#chip || technologies(project).includes(this.#chip) || project.tags.includes(this.#chip);
    return this.data.projects.filter((project) => filter(project) && matches(project) && chosen(project)).sort((a, b) => Number(b.isFavorite) - Number(a.isFavorite) || SORTS[this.data.settings.projects.sort](a, b));
  }

  #card(project) {
    const { actions } = this.app;
    const about = [...technologies(project)].slice(0, 4).join(' · ');
    const star = iconButton('star', project.isFavorite ? `Remove ${project.name} from favorites` : `Add ${project.name} to favorites`, () => attempt(() => ws('projects.update', { id: project.id, isFavorite: !project.isFavorite })));
    star.classList.add('star');
    star.setAttribute('aria-pressed', String(Boolean(project.isFavorite)));
    const node = h('article', { class: 'project-card' },
      projectIcon(project, 'huge'),
      h('div', { class: 'project-card-main' }, h('button', { type: 'button', class: 'link project-open', dataset: { focus: `project-${project.id}` }, title: `Open ${project.name}`, onClick: () => this.app.openProject(project.id) }, project.name), h('span', { class: 'ws-sub ellipsis' }, about || 'No technology detected'), h('span', { class: 'ws-sub ellipsis project-card-path', title: project.path }, project.path)),
      star,
      h('div', { class: 'project-card-foot' }, pill(project.state), h('span', { class: 'ws-sub ellipsis', title: stamp(project.lastAccessedAt) }, project.lastAccessedAt ? `Last opened ${timeAgo(project.lastAccessedAt / 1000)}` : 'Not opened yet')),
      h('div', { class: 'project-card-actions' }, project.running ? iconButton('stop', `Stop ${project.name}`, () => actions.stopAll(project.id)) : iconButton('play', `Start ${project.name}`, () => actions.startRequired(project), { disabled: project.availabilityStatus !== 'available' }), h('span', { class: 'round-arrow', 'aria-hidden': 'true' }, icon('arrowRight'))));
    return onContextMenu(node, () => this.#projectMenu(project));
  }

  #projectMenu(project) {
    const actions = this.app.actions;
    return [
      { label: 'Open', icon: 'folder', run: () => this.app.openProject(project.id) },
      { label: 'Start required commands', icon: 'play', run: () => actions.startRequired(project) },
      project.running ? { label: 'Stop everything', icon: 'stop', run: () => actions.stopAll(project.id) } : null,
      { label: 'Terminal here', icon: 'terminal', run: () => actions.openTerminal({ projectId: project.id }) },
      { label: 'Open in editor', icon: 'external', run: () => actions.openEditor(project) },
      project.metadata.isGitRepository ? { label: 'Open in Git', icon: 'repo', run: () => actions.openInGit(project) } : null,
      { label: 'Copy path', icon: 'copy', run: () => window.gitWorkflow.invoke('clipboard.writeText', { text: project.path }) },
      '-',
      { label: 'Remove from Prism…', icon: 'trash', danger: true, run: () => actions.removeProject(project) },
    ].filter(Boolean);
  }

  #drawDetail() {
    const project = this.store.project(this.selected);
    if (!project) return;
    void this.#loadGit();
    const own = (entry) => entry.projectId === project.id;
    const configurations = this.data.configurations.filter(own);
    const executions = this.data.executions.filter(own);
    const live = executions.filter((entry) => LIVE.has(entry.state));
    const environments = this.data.environments.filter((entry) => entry.projectIds?.includes(project.id));
    const terminals = this.data.terminals.filter((entry) => own(entry) && entry.status === 'active');
    const compose = this.#compose.filter(own);
    const git = this.app.gitStates.get(project);
    const context = { project, configurations, executions, live, environments, terminals, compose, git };
    draw(this.#head, [project, live.length], () => this.#header(context));
    draw(this.#tabs, [project.id, this.#tab, live.length], () => tabs(TABS.map(([id, label]) => [id, label, id === 'run' ? live.length : 0]), this.#tab, (tab) => this.open(project.id, tab), project.name));
    const inLogs = this.#tab === 'logs';
    this.#body.hidden = inLogs;
    this.#logBox.hidden = !inLogs;
    if (inLogs) return void this.#drawLogs(context);
    void this.#log.open(null);
    this.#source = null;
    const signature = [this.#tab, project, configurations, executions.slice(0, 20), live, environments.map((entry) => [entry.id, entry.name, entry.status.state]), terminals, compose, [...this.#services], git, this.data.docker.available];
    draw(this.#body, signature, () => ({ overview: () => this.#overview(context), run: () => this.#run(context), services: () => this.#servicesTab(context), git: () => this.#gitTab(context) })[this.#tab]());
  }

  #header({ project, live }) {
    const { actions } = this.app;
    const available = project.availabilityStatus === 'available';
    const { metadata } = project;
    const about = [...(metadata.technologies ?? []), ...(metadata.packageManagers ?? []).map((entry) => entry.name)];
    return [
      h('div', { class: 'ws-detail-head' }, projectIcon(project, 'large'), h('div', { class: 'list-main' }, h('h2', {}, project.name, pill(project.state)), h('span', { class: 'ws-sub selectable ellipsis', title: project.path }, project.path), about.length ? h('span', { class: 'ws-sub' }, about.join(' · ')) : null, project.description ? h('p', {}, project.description) : null, project.tags.length ? h('div', { class: 'ws-tags' }, project.tags.map((tag) => h('span', { class: 'tag' }, tag))) : null), h('div', { class: 'ws-actions' }, live.length ? button('Stop', { iconName: 'stop', onClick: () => actions.stopAll(project.id) }) : button('Start project', { kind: 'primary', iconName: 'play', disabled: !available, title: 'Starts the commands marked as required', onClick: () => actions.startRequired(project) }), button('Terminal', { iconName: 'terminal', disabled: !available, onClick: () => actions.openTerminal({ projectId: project.id }) }), this.#editorButton(project, available), menuButton('More for this project', () => [
        { label: 'Edit…', icon: 'edit', run: () => editProject(this.app, project) },
        { label: project.isFavorite ? 'Remove from favorites' : 'Add to favorites', icon: 'star', run: () => attempt(() => ws('projects.update', { id: project.id, isFavorite: !project.isFavorite })) },
        { label: 'Scan again', icon: 'refresh', disabled: !available, run: () => rescanProject(this.app, project) },
        { label: 'Show in file manager', icon: 'folder', disabled: !available, run: () => attempt(() => ws('projects.reveal', { id: project.id })) },
        { label: 'Change location…', icon: 'move', run: () => actions.relocateProject(project) },
        '-',
        { label: 'Remove from Prism…', icon: 'trash', danger: true, run: () => actions.removeProject(project) },
      ]))),
      available ? null : h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, project.availabilityStatus === 'denied' ? 'Prism may not read this folder.' : 'This folder no longer exists at its location.'), button('Check again', { small: true, onClick: () => attempt(() => ws('projects.revalidate', { id: project.id })) }), button('Locate…', { small: true, kind: 'primary', onClick: () => actions.relocateProject(project) })),
    ];
  }

  #overview(context) {
    const { project, configurations, executions, terminals } = context;
    const { metadata } = project;
    return [
      h('div', { class: 'summary-row' }, this.#summaries(context).map(([tab, label, value, detail]) => h('button', { type: 'button', class: 'summary-cell', dataset: { focus: `summary-${tab}` }, onClick: () => this.open(project.id, tab) }, h('span', { class: 'ws-sub' }, label), h('strong', { class: 'ellipsis' }, value), h('span', { class: 'ws-sub ellipsis' }, detail)))),
      this.#commands(project, configurations),
      terminals.length ? panel('Open terminals', 'terminal', null, terminals.map((entry) => h('button', { type: 'button', class: 'ws-row link', onClick: () => this.app.openTerminal(entry.id) }, h('span', { class: 'grow ellipsis' }, entry.name), h('span', { class: 'ws-sub ellipsis' }, entry.foreground && entry.busy ? `${entry.foreground} is running` : 'Idle'), icon('chevronRight')))) : null,
      this.#runs(executions.slice(0, 5), project),
      facts([['Registered', stamp(project.createdAt)], ['Last opened', stamp(project.lastAccessedAt)], (metadata.packages ?? []).length ? ['Packages', metadata.packages.join(', ')] : null]),
    ];
  }

  #summaries({ project, configurations, live, environments, compose, git }) {
    const services = compose.flatMap((entry) => this.#services.get(entry.id)?.services ?? entry.services);
    const up = services.filter((entry) => UP.has(entry.state)).length;
    const serviceText = this.data.docker.available ? `${up} of ${services.length} running` : plural(services.length, 'service');
    const serviceDetail = [services.length ? services.map((entry) => entry.name).join(', ') : 'No Compose file', environments.length ? plural(environments.length, 'environment') : null].filter(Boolean).join(' · ');
    const failed = configurations.filter((entry) => this.store.latest(entry.id)?.state === 'failed').length;
    const gitText = project.metadata.isGitRepository ? 'Reading…' : 'Not a repository';
    return [
      ['run', 'Commands', configurations.length ? `${live.length} running` : 'None saved', [plural(configurations.length, 'command'), failed ? `${failed} failed` : null].filter(Boolean).join(' · ')],
      ['services', 'Services', services.length ? serviceText : 'None', serviceDetail],
      ['git', 'Git', git?.branch ?? (git ? 'Detached commit' : gitText), git ? `${changeText(git)} · ${syncText(git)}` : 'Open Git for more'],
    ];
  }

  #commands(project, configurations) {
    return panel('Commands', 'play', button('Add', { small: true, iconName: 'plus', onClick: () => editConfiguration(this.app, { projectId: project.id }) }), configurations.length ? configurations.map((configuration) => configurationRow(this.app, configuration)) : h('div', { class: 'ws-none' }, 'No commands saved. Add one, or scan the project again from its menu.'));
  }

  #runs(executions, project) {
    return panel('Recent runs', 'history', executions.length ? button('Run Manager', { small: true, kind: 'ghost', onClick: () => this.app.openRuns('history') }) : null, executions.length ? executions.map((entry) => h('button', { type: 'button', class: 'ws-row link', dataset: { focus: `run-${entry.id}` }, onClick: () => this.app.openExecution(entry.id) }, h('span', { class: 'grow ellipsis' }, entry.name), h('span', { class: 'ws-sub nowrap', title: stamp(entry.startedAt) }, timeAgo(entry.startedAt / 1000)), executionPill(entry))) : h('div', { class: 'ws-none' }, `Nothing was run in ${project.name} yet.`));
  }

  #run({ project, configurations, executions }) {
    const available = project.availabilityStatus === 'available';
    return [this.#quickRun(project, available), this.#commands(project, configurations), this.#runs(executions.slice(0, 20), project)];
  }

  #servicesTab({ project, compose, environments }) {
    const { docker } = this.data;
    const { app } = this;
    if (!compose.length && !environments.length) return empty('layers', 'No services', 'Services come from a compose.yml in the project folder, or from an environment that uses this project.', button('Scan again', { iconName: 'refresh', onClick: () => rescanProject(app, project) }), button('Environments', { onClick: () => app.show('environments') }));
    return [
      compose.length && !docker.available ? h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, `Docker is not connected, so services cannot be started. ${docker.message ?? ''}`), button('Open Docker', { small: true, onClick: () => app.openDocker('containers') })) : null,
      compose.map((entry) => this.#composePanel(entry)),
      environments.length ? panel('Environments', 'layers', button('All environments', { small: true, kind: 'ghost', onClick: () => app.show('environments') }), environments.map((entry) => h('button', { type: 'button', class: 'ws-row link', dataset: { focus: `environment-${entry.id}` }, onClick: () => app.openEnvironment(entry.id) }, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, entry.name), h('span', { class: 'ws-sub' }, plural(entry.components.length, 'component'))), pill(entry.status.state)))) : null,
    ];
  }

  #composePanel(entry) {
    const { available } = this.data.docker;
    const known = this.#services.get(entry.id);
    const services = known?.services ?? entry.services;
    const run = (action, names = []) => attempt(() => ws('compose.run', { id: entry.id, action, services: names }));
    const up = services.some((service) => UP.has(service.state));
    const blocked = !available || !entry.exists || Boolean(entry.problem);
    return panel(
      entry.composeFilePath.split(/[\\/]/).at(-1),
      'container',
      h('div', { class: 'page-actions' }, button('Open in Docker', { small: true, kind: 'ghost', onClick: () => this.app.openDocker('compose') }), up ? button('Stop all', { small: true, iconName: 'stop', disabled: !available, busy: true, onClick: () => run('stop') }) : button('Start all', { small: true, iconName: 'play', disabled: blocked, busy: true, onClick: () => run('up') })),
      entry.problem || known?.error ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, entry.problem ?? known.error)) : null,
      services.map((service) => this.#service(entry, service, run, blocked)),
    );
  }

  #service(entry, service, run, blocked) {
    const containers = service.containers ?? [];
    const running = containers.find((container) => container.state === 'running');
    const detail = [service.image ?? (service.build ? 'Built here' : null), service.dependsOn.length ? `after ${service.dependsOn.map((item) => item.service).join(', ')}` : null].filter(Boolean).join(' · ');
    return h('div', { class: 'ws-row' }, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, service.name), h('span', { class: 'ws-sub ellipsis' }, detail)), service.state ? pill(service.state) : null, h('div', { class: 'row-actions' }, running ? iconButton('stop', `Stop ${service.name}`, () => run('stop', [service.name])) : iconButton('play', `Start ${service.name}`, () => run('up', [service.name]), { disabled: blocked }), iconButton('log', `Logs of ${service.name}`, () => this.#showLog({ kind: 'compose', id: `${entry.id}/${service.name}`, name: service.name }), { disabled: !containers.length }), iconButton('terminal', `Shell in ${service.name}`, () => this.app.actions.containerTerminal(running.id), { disabled: !running })));
  }

  #gitTab({ project, git }) {
    const { actions } = this.app;
    if (!project.metadata.isGitRepository) return empty('repo', 'Not a Git repository', 'If you create one in this folder, scan the project again.', button('Scan again', { iconName: 'refresh', onClick: () => rescanProject(this.app, project) }));
    if (git === undefined) return h('div', { class: 'ws-none' }, 'Reading the repository…');
    if (!git || git.error || git.missing) return h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `The repository could not be read. ${git?.error ?? ''}`), button('Try again', { small: true, onClick: () => this.#loadGit(true) }));
    return [
      git.operation ? h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, `A ${git.operation} is in progress.`)) : null,
      facts([
        ['Branch', git.branch ?? 'Detached commit'],
        ['Changes', changeText(git)],
        ['Upstream', git.upstream ? `${git.upstream}: ${syncText(git).toLowerCase()}` : 'None'],
        ['Last commit', git.lastCommit ? `${git.lastCommit.subject} (${git.lastCommit.short}, ${git.lastCommit.author}, ${timeAgo(git.lastCommit.date)})` : 'No commits yet'],
        git.stashes ? ['Stashes', String(git.stashes)] : null,
      ]),
      h('div', { class: 'ws-actions start' }, button('Open in Git', { kind: 'primary', iconName: 'repo', title: changeCount(git) ? 'Review and commit the changes' : null, onClick: () => actions.openInGit(project) })),
    ];
  }

  #showLog(source) {
    this.#source = source;
    this.open(this.selected, 'logs');
  }

  #sources({ configurations, executions, compose, environments }) {
    const runs = configurations.map((entry) => this.store.latest(entry.id)).filter(Boolean);
    const loose = executions.filter((entry) => !entry.configurationId).slice(0, 5);
    return [
      ...[...runs, ...loose].sort((a, b) => Number(LIVE.has(b.state)) - Number(LIVE.has(a.state)) || b.startedAt - a.startedAt).map((entry) => ({ kind: 'execution', id: entry.id, name: entry.name, note: LIVE.has(entry.state) ? 'running' : entry.state })),
      ...(this.data.docker.available ? compose.flatMap((entry) => entry.services.map((service) => ({ kind: 'compose', id: `${entry.id}/${service.name}`, name: service.name, note: 'service' }))) : []),
      ...environments.map((entry) => ({ kind: 'environment', id: entry.id, name: entry.name, note: 'environment' })),
    ];
  }

  #drawLogs(context) {
    const sources = this.#sources(context);
    const current = sources.find((source) => this.#source && sourceKey(source) === sourceKey(this.#source)) ?? this.#source ?? sources[0] ?? null;
    this.#source = current;
    this.#log.node.hidden = !current;
    draw(this.#logBar, [sources, current], () => {
      if (!current) return empty('log', 'No output yet', 'Start a command or a service of this project to see its output here.');
      const picker = h('select', { 'aria-label': 'Log source', dataset: { focus: 'log-source' }, onChange: () => this.#showLog(sources.find((source) => sourceKey(source) === picker.value)) }, sources.map((source) => h('option', { value: sourceKey(source), selected: sourceKey(source) === sourceKey(current) }, `${source.name} (${source.note})`)));
      return pageBar(picker, button('Open in Logs', { small: true, kind: 'ghost', iconName: 'arrowRight', onClick: () => this.app.openLogs(current) }));
    });
    void this.#log.open(current);
  }

  #quickRun(project, available) {
    const line = h('input', { type: 'text', class: 'mono', placeholder: 'Run a command once, for example npm test', 'aria-label': 'Run a command once', spellcheck: 'false', disabled: !available, dataset: { focus: 'quick-run' } });
    const run = async () => {
      if (!line.value.trim()) return;
      const { ok, value } = await attempt(() => ws('executions.run', { projectId: project.id, line: line.value }));
      if (!ok) return;
      await this.store.refresh();
      await this.app.openExecution(value.id);
    };
    line.addEventListener('keydown', (event) => event.key === 'Enter' && void run());
    return h('div', { class: 'ws-inline' }, line, button('Run', { iconName: 'play', disabled: !available, onClick: run }));
  }

  #editorButton(project, available) {
    const node = button('Editor', { iconName: 'external', disabled: !available, onClick: async () => {
      const { ok, value } = await attempt(() => ws('editors.list'));
      if (!ok) return;
      const preferred = this.data.settings.projects.defaultEditor;
      if (preferred || value.length < 2) {
        await this.app.actions.openEditor(project);
        return;
      }
      menu(node, value.map((editor) => ({ label: editor.name, run: () => this.app.actions.openEditor(project, editor.id) })));
    } });
    return node;
  }

  async #loadGit(force = false) {
    const project = this.store.project(this.selected);
    if (!project) return;
    if ((await this.app.gitStates.load([project], { force })) && this.mounted && this.selected === project.id) this.#drawDetail();
  }

  async #loadServices() {
    const projectId = this.selected;
    if (!projectId) return;
    const compose = await ws('compose.list', { projectId }).catch(() => []);
    if (this.data.docker.available) await Promise.all(compose.filter((entry) => entry.exists).map(async (entry) => {
      this.#services.set(entry.id, await ws('compose.services', { id: entry.id }).then((services) => ({ services }), (error) => ({ error: error.message })));
    }));
    if (projectId !== this.selected) return;
    this.#compose = compose;
    if (this.mounted) this.#drawDetail();
  }
}

export function configurationRow(app, configuration, { onOpen = null, active = false } = {}) {
  const { actions, store } = app;
  const running = store.data.executions.filter((entry) => entry.configurationId === configuration.id && LIVE.has(entry.state));
  const latest = store.latest(configuration.id);
  const [live] = running;
  const restarting = !live && latest?.nextRestartAt;
  const project = store.project(configuration.projectId);
  const open = onOpen ?? (() => app.openRuns('configurations', configuration.id));
  return h(
    'div',
    { class: `ws-row ${configuration.enabled ? '' : 'off'} ${active ? 'active' : ''}`, 'aria-current': active ? 'true' : null },
    h('button', { type: 'button', class: 'list-main link', dataset: { focus: `configuration-${configuration.id}` }, onClick: open }, h('span', { class: 'list-title' }, configuration.name, configuration.isRequired ? h('span', { class: 'tag' }, 'required') : null, configuration.enabled ? null : h('span', { class: 'tag' }, 'disabled')), h('span', { class: 'ws-sub ellipsis' }, h('code', {}, configuration.command))),
    live ? h('span', { class: 'ws-sub' }, uptime(live.startedAt)) : null,
    running.length > 1 ? h('span', { class: 'tag' }, `${running.length} instances`) : null,
    latest ? executionPill(live ?? latest) : null,
    restarting ? button('Cancel restart', { small: true, onClick: () => actions.cancelRestart(latest) }) : null,
    live ? [iconButton('restart', `Restart ${configuration.name}`, () => actions.restart(live)), iconButton('stop', `Stop ${configuration.name}`, () => actions.stop(live), { disabled: live.state === 'stopping' })] : null,
    !live || configuration.allowMultipleInstances ? iconButton('play', `Start ${configuration.name}`, () => actions.start(configuration), { disabled: !configuration.enabled || project?.availabilityStatus !== 'available' }) : null,
    menuButton(`More for ${configuration.name}`, () => [
      { label: 'Edit…', icon: 'edit', run: () => editConfiguration(app, { configuration }) },
      { label: 'Duplicate', icon: 'copy', run: () => attempt(() => ws('configurations.duplicate', { id: configuration.id })) },
      { label: 'Check for problems', icon: 'check', run: () => checkConfiguration(configuration) },
      live ? { label: 'Force stop…', icon: 'stop', danger: true, run: () => actions.terminate(live) } : null,
      '-',
      { label: 'Delete…', icon: 'trash', danger: true, run: () => guarded('configurations.delete', { id: configuration.id }, { success: 'Deleted.' }) },
    ]),
  );
}

async function checkConfiguration(configuration) {
  const { ok, value } = await attempt(() => ws('configurations.validate', { id: configuration.id }));
  if (!ok) return;
  if (value.valid) toast('success', `${configuration.name} is ready to run.`, { detail: value.warnings.join('\n') || undefined });
  else toast('error', `${configuration.name} cannot run yet.`, { detail: [...value.problems, ...value.warnings].join('\n') });
}

