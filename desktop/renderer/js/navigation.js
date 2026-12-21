import { h, icon } from './dom.js';
import { moduleOf } from './modules.js';
import { plural } from './format.js';
import { draw } from './workspace/widgets.js';

const MAIN = ['overview', 'projects', 'runs', 'terminal', 'docker', 'environments', 'monitoring', 'logs'];
const LAST = ['home', 'settings'];

function healthOf(problems) {
  if (problems === null) return ['Checking…', 'Reading the state of your workspace', 'loader'];
  if (!problems) return ['System healthy', 'No failed runs, environments, containers or missing folders', 'circleCheck'];
  return [`${problems} ${problems === 1 ? 'needs' : 'need'} attention`, `${plural(problems, 'problem')} listed on Home`, 'alert'];
}

export class Sidebar {
  #app;
  #nav;
  #foot;
  #narrow = window.matchMedia('(max-width: 1100px)');
  #override = null;
  #route = null;

  constructor(app, { nav, foot }) {
    this.#app = app;
    this.#nav = nav;
    this.#foot = foot;
    this.#narrow.addEventListener('change', () => {
      this.#override = null;
      this.#apply();
    });
  }

  get collapsed() {
    if (this.#narrow.matches) return this.#override ?? true;
    return localStorage.getItem('sidebar.collapsed') === 'on';
  }

  set collapsed(value) {
    if (this.#narrow.matches) this.#override = value;
    else localStorage.setItem('sidebar.collapsed', value ? 'on' : 'off');
    this.#apply();
  }

  render(route) {
    this.#route = route;
    this.#apply();
  }

  #apply() {
    const { collapsed } = this;
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    const toggle = document.getElementById('sidebar-toggle');
    toggle.title = collapsed ? 'Expand the sidebar' : 'Collapse the sidebar';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    const route = this.#route;
    if (!route) return;
    draw(this.#nav, [route, collapsed], () => [MAIN.map((view) => this.#item(view)), h('hr', { class: 'side-divider' }), LAST.map((view) => this.#item(view))]);
    draw(this.#foot, [route.problems, collapsed], () => this.#health(route.problems));
  }

  #health(problems) {
    const [label, title, iconName] = healthOf(problems);
    return h('button', { type: 'button', class: `side-health ${problems ? 'bad' : ''}`, title, 'aria-label': `${label}. ${title}`, dataset: { focus: 'side-health' }, onClick: () => this.#app.show('overview') }, icon(iconName), h('span', { class: 'side-label' }, label));
  }

  #item(view) {
    const { label, iconName } = moduleOf(view);
    const { active, badges } = this.#route;
    const isActive = active === view;
    const badge = badges[view];
    const hint = badge ? `${label}: ${badge.title}` : label;
    return h(
      'button',
      { type: 'button', class: `nav-item side-item${isActive ? ' active' : ''}`, 'aria-current': isActive ? 'page' : null, title: this.collapsed ? hint : null, 'aria-label': badge ? `${label}, ${badge.title}` : label, dataset: { view, focus: `side-${view}` }, onClick: () => this.#app.show(view) },
      icon(iconName),
      h('span', { class: 'side-label' }, label),
      badge ? h('span', { class: `badge ${badge.tone}`, title: badge.title }, badge.count) : null,
    );
  }
}
