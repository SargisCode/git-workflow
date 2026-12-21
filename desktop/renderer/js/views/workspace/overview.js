import { button, h, icon } from '../../dom.js';
import { moduleOf, moduleTile } from '../../modules.js';
import { plural, timeAgo } from '../../format.js';
import { changeCount } from '../../workspace/git-states.js';
import { ws } from '../../workspace/api.js';
import { problemsOf, repositoriesOf } from '../../workspace/problems.js';
import { registerProject } from '../../workspace/project-dialogs.js';
import { LIVE } from '../../workspace/store.js';
import { draw, empty, executionPill, iconButton, meter, panel, percent, pill, problem, segmented, sparkline, stamp, uptime } from '../../workspace/widgets.js';
import { WorkspaceView } from '../../workspace/view.js';

const TONES = ['blue', 'green', 'purple', 'sky', 'orange', 'red'];
const toneOf = (name) => TONES[[...name].reduce((sum, letter) => sum + letter.codePointAt(0), 0) % TONES.length];

export const projectIcon = (project, size = '') => {
  if (project.icon?.startsWith('data:image/')) return h('img', { class: `ws-project-icon ${size}`, src: project.icon, alt: '' });
  return h('span', { class: `ws-project-icon tone-${toneOf(project.name)} ${size}`, 'aria-hidden': 'true' }, project.icon || project.name.slice(0, 2).toUpperCase());
};

const SEVERITY = { error: ['red', 'circleX'], warning: ['amber', 'alert'], success: ['green', 'circleCheck'] };
const DAY = 86_400_000;
const LOADS = 40;
const SHOWN = 5;
const EVENTS = 6;

const isImportant = (entry) => entry.severity in SEVERITY || entry.type.startsWith('project.');

function merge(entries) {
  const merged = new Map();
  for (const entry of entries) {
    const known = merged.get(entry.message);
    if (known) known.times += 1;
    else merged.set(entry.message, { entry, times: 1 });
  }
  return [...merged.values()];
}

export class OverviewView extends WorkspaceView {
  name = 'overview';
  #loads = [];
  #unmeasured = false;
  #system = null;
  #allProblems = false;
  #allActivity = false;
  #attention;
  #modules;
  #status;
  #work;
  #activity;

  title() {
    return 'Home';
  }

  async reload() {
    await this.#loadGit(true);
  }

  mount() {
    this.#attention = h('div', { class: 'home-attention' });
    this.#modules = h('nav', { class: 'module-grid', 'aria-label': 'Areas' });
    this.#status = h('div', { class: 'home-status' });
    this.#work = h('div', { class: 'home-work' });
    this.root.append(this.#attention, this.#modules, this.#status, this.#work);
    this.every(() => 60_000, () => this.#loadGit());
    this.every(() => this.data.settings?.monitoring.interval ?? 3000, async () => {
      this.#system = await ws('monitoring.system');
      if (this.mounted) this.update();
    });
    this.every(() => Math.max(10_000, this.data.settings?.docker.monitoringInterval ?? 10_000), () => this.#measureContainers());
  }

  async #measureContainers() {
    if (!this.data.docker.available) {
      this.#loads = [];
      return;
    }
    const measured = await ws('docker.stats').catch(() => null);
    this.#unmeasured = !measured;
    if (measured) this.#addLoad(measured.containers);
    if (this.mounted) this.update();
  }

  #addLoad(containers) {
    this.#loads = [...this.#loads, { at: Date.now(), value: containers.reduce((sum, entry) => sum + (entry.cpu ?? 0), 0) }].slice(-LOADS);
  }

  async #loadNewProjects() {
    const fresh = this.data.projects.filter((project) => this.app.gitStates.get(project) === undefined);
    if ((await this.app.gitStates.load(fresh)) && this.mounted) this.update();
  }

  async #loadGit(force = false) {
    const [overview] = await Promise.all([this.app.call('home.overview').catch((error) => ({ error: error.message })), this.app.gitStates.load(this.data.projects, { force })]);
    this.app.gitOverview = overview;
    this.app.refreshStatus();
    if (this.mounted) this.update();
  }

  update() {
    void this.#loadNewProjects();
    const { executions, activity } = this.data;
    const live = executions.filter((entry) => LIVE.has(entry.state));
    const recent = this.#recent();
    this.#drawAttention();
    draw(this.#modules, this.#areas(live).map(({ run, ...area }) => area), () => this.#areas(live).map((area) => this.#area(area)));
    this.#drawStatus(live);
    draw(this.#work, [recent.map((project) => [project, this.app.gitStates.get(project)]), this.#allActivity, activity.map((entry) => entry.id)], () => [this.#recentProjects(recent), this.#recentActivity(activity)]);
  }

  #drawStatus(live) {
    if (!this.#status.childElementCount) this.#status.append(h('div'), h('div'), h('div'));
    const [running, docker, system] = this.#status.children;
    draw(running, live, () => this.#runningNow(live));
    draw(docker, [this.data.docker, this.app.dockerSummary, this.#loads, this.#unmeasured], () => this.#dockerStatus());
    draw(system, this.#system, () => this.#resources());
  }

  #recent() {
    return [...this.data.projects].sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, 5);
  }

  #drawAttention() {
    const problems = problemsOf(this.app);
    this.#attention.hidden = !problems.length;
    draw(this.#attention, [this.#allProblems, problems.map(({ key, text }) => [key, text])], () => {
      if (!problems.length) return null;
      const shown = this.#allProblems ? problems : problems.slice(0, SHOWN);
      const more = problems.length > SHOWN ? button(this.#allProblems ? 'Show fewer' : `Show all ${problems.length}`, { small: true, kind: 'ghost', onClick: () => {
        this.#allProblems = !this.#allProblems;
        this.update();
      } }) : null;
      return h('section', { class: 'card ws-panel attention' }, h('div', { class: 'card-head' }, h('h2', { class: 'card-title' }, icon('alert'), 'Needs attention', h('span', { class: 'badge' }, problems.length)), more), h('div', { class: 'ws-panel-body', role: 'list' }, shown.map((entry) => problem(entry))));
    });
  }

  #areas(live) {
    const { projects, environments, terminals, docker, activity } = this.data;
    const { app } = this;
    const failed = this.store.failedRuns().length;
    const shells = terminals.filter((entry) => entry.status === 'active').length;
    const active = environments.filter((entry) => !['idle', 'stopped'].includes(entry.status.state)).length;
    const errors = activity.filter((entry) => entry.severity === 'error' && Date.now() - entry.at < DAY).length;
    const repositories = repositoriesOf(app);
    const changed = repositories.filter((item) => changeCount(item)).length;
    const containers = app.dockerSummary;
    const area = (view, about, text, tone = '', run = () => app.show(view)) => ({ view, about, text, tone, run });
    const runs = [live.length ? `${live.length} running` : null, failed ? `${failed} failed` : null].filter(Boolean).join(', ');
    const on = (count) => (count ? 'ok' : '');
    const dockerText = containers ? `${containers.running} of ${plural(containers.total, 'container')} running` : 'Connected';
    const idleDocker = docker.status === 'connecting' ? 'Connecting…' : 'Not connected';
    const gitText = [plural(repositories.length, 'repository', 'repositories'), changed ? `${changed} changed` : null].filter(Boolean).join(', ');
    return [
      area('home', 'Repositories and commits', app.gitOverview ? gitText : 'Reading…', on(repositories.length)),
      area('projects', 'Manage your projects', projects.length ? plural(projects.length, 'project') : 'None yet', on(projects.length)),
      area('runs', 'Run commands and servers', runs || 'Nothing running', failed ? 'error' : on(live.length)),
      area('terminal', 'Integrated terminals', shells ? `${shells} open` : 'None open', on(shells)),
      area('docker', 'Containers and Compose', docker.available ? dockerText : idleDocker, on(docker.available), () => app.openDocker('containers')),
      area('environments', 'Services started together', environments.length ? `${active} of ${environments.length} active` : 'None yet', on(active)),
      area('monitoring', 'System and processes', this.#system ? `Processor ${percent(this.#system.cpu)}` : 'Measuring…', on(this.#system)),
      area('logs', 'Output in one place', errors ? `${plural(errors, 'error')} today` : 'No errors today', errors ? 'error' : 'ok'),
    ];
  }

  #area({ view, about, text, tone, run }) {
    return h('button', { type: 'button', class: 'module-card', dataset: { card: view, focus: `card-${view}` }, onClick: run }, moduleTile(view, 'large'), h('span', { class: 'module-card-title' }, moduleOf(view).label), h('span', { class: 'module-card-about' }, about), h('span', { class: `module-card-state tabular ${tone}` }, h('span', { class: `dot ${tone}` }), text), h('span', { class: 'round-arrow', 'aria-hidden': 'true' }, icon('arrowRight')));
  }

  #dockerStatus() {
    const { docker } = this.data;
    const summary = this.app.dockerSummary;
    const state = docker.available ? pill('available', 'Connected') : pill(docker.status === 'connecting' ? 'connecting' : 'stopped', docker.status === 'connecting' ? null : 'Not connected');
    if (!docker.available) return panel('Docker status', 'container', state, h('div', { class: 'ws-none' }, docker.message || 'Containers appear here once Docker is running.'), h('div', { class: 'ws-actions start pad' }, button('Open Docker', { small: true, onClick: () => this.app.openDocker('containers') })));
    const counts = summary ? `${plural(summary.total, 'container')} • ${plural(summary.images, 'image')}` : 'Counting…';
    return panel('Docker status', 'container', state, h('div', { class: 'docker-status' }, h('span', { class: 'ws-sub' }, counts), this.#unmeasured ? h('div', { class: 'sparkline-wait' }, 'Docker gave no measurements.') : sparkline(this.#loads, { label: 'Processor use of all containers', format: percent })));
  }

  #resources() {
    const action = button('Monitoring', { small: true, kind: 'ghost', onClick: () => this.app.show('monitoring') });
    if (!this.#system) return panel('System resources', 'gauge', action, h('div', { class: 'ws-none' }, 'Measuring…'));
    const { cpu, memory, disk } = this.#system;
    const bar = (tone, label, value) => h('div', { class: `tone-${tone}` }, meter(label, value));
    return panel('System resources', 'gauge', action, h('div', { class: 'resource-list' }, bar('blue', 'Processor', cpu), memory ? bar('purple', 'Memory', (memory.used / memory.total) * 100) : null, disk ? bar('green', 'Disk', ((disk.total - disk.available) / disk.total) * 100) : null));
  }

  #recentProjects(recent) {
    if (!recent.length) return h('section', { class: 'card ws-panel' }, empty('folder', 'Add your first project', 'Prism finds its commands, Compose files and Git repository. Nothing is run until you start it.', button('Add project', { kind: 'primary', iconName: 'plus', onClick: () => registerProject(this.app) })));
    return panel('Recent projects', 'folder', h('div', { class: 'page-actions' }, button('All projects', { small: true, kind: 'ghost', onClick: () => this.app.show('projects') }), button('Add project', { small: true, iconName: 'plus', onClick: () => registerProject(this.app) })), recent.map((project) => this.#project(project)));
  }

  #project(project) {
    const { actions } = this.app;
    const git = this.app.gitStates.get(project);
    const available = project.availabilityStatus === 'available';
    const count = changeCount(git);
    return h(
      'div',
      { class: 'ws-row project-row' },
      h('button', { type: 'button', class: 'link project-main', dataset: { focus: `project-${project.id}` }, onClick: () => this.app.openProject(project.id) }, projectIcon(project), h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, project.name), h('span', { class: 'ws-sub ellipsis', title: project.path }, [(project.metadata.technologies ?? []).slice(0, 3).join(', '), project.path].filter(Boolean).join(' · ')))),
      git?.branch ? h('button', { type: 'button', class: 'link project-git', title: `Open ${project.name} in Git`, onClick: () => actions.openInGit(project) }, icon('branch'), h('span', { class: 'ellipsis' }, git.branch), h('span', { class: 'ws-sub nowrap' }, count ? plural(count, 'change') : 'clean')) : null,
      pill(project.state),
      h('div', { class: 'row-actions' },
        project.running ? iconButton('stop', `Stop ${project.name}`, () => actions.stopAll(project.id)) : iconButton('play', `Start ${project.name}`, () => actions.startRequired(project), { disabled: !available }),
        iconButton('terminal', `Terminal in ${project.name}`, () => actions.openTerminal({ projectId: project.id }), { disabled: !available })),
    );
  }

  #runningNow(live) {
    const action = button('View all', { small: true, kind: 'ghost', title: 'Open Run Manager', onClick: () => this.app.openRuns('running') });
    if (!live.length) return panel('Running processes', 'play', action, h('div', { class: 'ws-none' }, 'Nothing is running. Start a project, or a command in Run Manager.'));
    return panel('Running processes', 'play', action, live.slice(0, 5).map((entry) => this.#execution(entry)), live.length > 5 ? h('button', { type: 'button', class: 'ws-row link more', onClick: () => this.app.openRuns('running') }, `${live.length - 5} more`) : null);
  }

  #execution(execution) {
    return h('div', { class: 'ws-row' }, h('button', { type: 'button', class: 'list-main link', dataset: { focus: `execution-${execution.id}` }, onClick: () => this.app.openExecution(execution.id) }, h('span', { class: 'list-title' }, execution.name), h('span', { class: 'ws-sub ellipsis' }, [execution.projectName, execution.pid ? `PID ${execution.pid}` : null].filter(Boolean).map((part) => `${part} · `), uptime(execution.startedAt))), executionPill(execution), iconButton('stop', `Stop ${execution.name}`, () => this.app.actions.stop(execution), { disabled: execution.state === 'stopping' }));
  }

  #recentActivity(activity) {
    const important = activity.filter(isImportant);
    const entries = merge(this.#allActivity ? activity : important).slice(0, EVENTS);
    const hidden = activity.length - important.length;
    const choice = segmented([['important', 'Important'], ['all', 'Everything']], this.#allActivity ? 'all' : 'important', (value) => {
      this.#allActivity = value === 'all';
      this.update();
    }, 'Which events');
    const none = hidden ? `Nothing important. ${plural(hidden, 'routine event')} under Everything.` : 'What happens in your projects appears here.';
    return panel('Recent activity', 'history', activity.length ? choice : null, entries.length ? entries.map((item) => this.#event(item)) : h('div', { class: 'ws-none' }, none));
  }

  #event({ entry, times }) {
    const [tone, iconName] = SEVERITY[entry.severity] ?? ['', 'info'];
    return h('button', { type: 'button', class: 'ws-row link', title: entry.message, dataset: { focus: `event-${entry.id}` }, onClick: () => this.app.openActivity(entry) }, h('span', { class: `status ${tone}` }, icon(iconName)), h('span', { class: 'grow ellipsis' }, entry.message), times > 1 ? h('span', { class: 'badge', title: `Happened ${times} times` }, `×${times}`) : null, h('time', { class: 'ws-sub nowrap', title: stamp(entry.at) }, timeAgo(entry.at / 1000)));
  }
}
