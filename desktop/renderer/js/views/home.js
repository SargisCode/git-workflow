import { h, icon, replace } from '../dom.js';
import { plural } from '../format.js';
import { STATES, repoCard } from '../repo-card.js';
import { groupNameMatches, searchGroups, searchRepositories } from '../repo-search.js';

const SEGMENTS = ['attention', 'error', 'missing', 'sync', 'changes', 'clean'];

function greeting(date = new Date()) {
  const hour = date.getHours();
  if (hour < 5) return 'Good evening';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

export class HomeView {
  #app;
  #data = null;
  #token = 0;
  #query = '';
  #input = null;
  #body = null;

  constructor(app) {
    this.#app = app;
  }

  title() {
    return 'Home';
  }

  invalidate() {
    this.#data = null;
  }

  focusSearch() {
    this.#input?.focus();
    this.#input?.select();
  }

  async render(root) {
    if (!this.#data) replace(root, h('div', { class: 'empty-state' }, icon('refresh'), h('strong', {}, 'Reading your repositories…')));
    const token = ++this.#token;
    try {
      const data = await this.#app.call('home.overview');
      if (token !== this.#token) return;
      this.#data = data;
    } catch (error) {
      if (token !== this.#token) return;
      if (!this.#data) replace(root, h('div', { class: 'empty-state' }, icon('alert'), h('strong', {}, 'Could not read your repositories'), error.message));
      return;
    }
    this.#draw(root);
  }

  #draw(root) {
    const data = this.#data;
    const app = this.#app;
    const name = app.account?.username;
    const nothing = !data.totals.repositories && !data.groups.length;
    const today = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date());
    const summaryLine = [plural(data.totals.repositories, 'repository', 'repositories'), plural(data.totals.groups, 'group'), data.totals.attention ? `${data.totals.attention} need attention` : 'nothing needs attention'].join(' · ');
    const stat = (label, value, tone) => h('div', { class: `hero-stat ${tone}` }, h('span', { class: 'stat-value' }, value), h('span', { class: 'stat-label' }, label));
    const header = h(
      'div',
      { class: 'hero home-hero' },
      h('div', { class: 'hero-text' }, h('span', { class: 'hero-eyebrow' }, today), h('h2', {}, name ? `${greeting()}, ${name}` : 'Welcome'), h('div', { class: 'sub' }, summaryLine)),
      nothing
        ? null
        : h(
            'div',
            { class: 'hero-stats' },
            stat('Repositories', data.totals.repositories, 'accent'),
            stat('Groups', data.totals.groups, 'violet'),
            stat('With changes', data.totals.changes, 'amber'),
            stat('Need attention', data.totals.attention, data.totals.attention ? 'red' : 'green'),
          ),
    );
    const action = (iconName, title, detail, onClick, primary = false) => h('button', { type: 'button', class: `quick-action${primary ? ' primary' : ''}`, onClick }, icon(iconName), h('span', { class: 'quick-text' }, h('strong', {}, title), h('span', { class: 'sub' }, detail)));
    const actions = h(
      'div',
      { class: 'quick-actions' },
      action('folder', 'Open repository', 'A folder on this computer', () => app.command('open'), true),
      action('fetch', 'Clone', 'From GitHub or any URL', () => app.command('clone')),
      action('plus', 'New repository', 'Start from an empty folder', () => app.command('init')),
      action('apps', 'New group', 'Repositories of one app', () => app.newGroup()),
    );
    if (nothing) {
      replace(
        root,
        h(
          'div',
          { class: 'group-page' },
          header,
          actions,
          h('div', { class: 'empty-state home-empty' }, icon('folder'), h('strong', {}, 'No repositories yet'), 'Open a folder that contains a Git repository, or create a group for the repositories of one application.'),
        ),
      );
      return;
    }
    this.#input = h('input', { type: 'search', class: 'home-search-input', placeholder: 'Search repositories and groups', value: this.#query, 'aria-label': 'Search repositories and groups', spellcheck: 'false', autocomplete: 'off' });
    this.#input.addEventListener('input', () => {
      this.#query = this.#input.value;
      this.#drawBody();
    });
    this.#input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.#input.value) {
        event.preventDefault();
        this.#input.value = '';
        this.#query = '';
        this.#drawBody();
      } else if (event.key === 'Enter') {
        this.#openFirst();
      }
    });
    this.#body = h('div', { class: 'home-body' });
    replace(root, h('div', { class: 'group-page home-page' }, header, actions, h('label', { class: 'home-search' }, icon('search'), this.#input), this.#body));
    this.#drawBody();
  }

  #drawBody() {
    const data = this.#data;
    if (!this.#body || !data) return;
    if (this.#query.trim()) {
      replace(this.#body, this.#results(data));
      return;
    }
    const app = this.#app;
    replace(
      this.#body,
      h(
        'div',
        { class: 'home-sections' },
        data.attention.length ? this.#section('Needs attention', 'alert', data.attention.length, h('div', { class: 'repo-grid' }, data.attention.map((item) => this.#repoCard(item, { reasons: item.reasons })))) : null,
        this.#section(
          'Groups',
          'apps',
          data.groups.length,
          h(
            'div',
            { class: 'home-groups' },
            data.groups.map((group) => this.#groupCard(group)),
            h('button', { type: 'button', class: 'home-create', onClick: () => app.newGroup() }, icon('plus'), h('div', {}, h('strong', {}, data.groups.length ? 'New group' : 'Create a group'), h('div', { class: 'sub' }, 'Collect the repositories of one application to see them together.'))),
          ),
          data.groupsError ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, data.groupsError.message)) : null,
        ),
        data.recent.length ? this.#section('Recent repositories', 'history', data.recent.length, h('div', { class: 'repo-grid' }, data.recent.map((item) => this.#repoCard(item)))) : null,
        data.registered.length ? this.#section('Registered repositories', 'check', data.registered.length, h('div', { class: 'repo-grid' }, data.registered.map((item) => this.#repoCard(item, { label: item.registration })))) : null,
      ),
    );
  }

  #openFirst() {
    const group = searchGroups(this.#data.groups, this.#query)[0];
    if (group && groupNameMatches(group, this.#query)) return this.#app.showGroup(group.name);
    const first = searchRepositories(this.#data.repositories ?? [], this.#query).find((item) => !item.missing && !item.error);
    if (first) return this.#app.openRepository(first.path);
    if (group) return this.#app.showGroup(group.name);
    return null;
  }

  #results(data) {
    const repositories = searchRepositories(data.repositories ?? [], this.#query);
    const groups = searchGroups(data.groups, this.#query);
    const groupsFirst = groups.length > 0 && groupNameMatches(groups[0], this.#query);
    const groupSection = groups.length ? this.#section('Groups', 'apps', groups.length, h('div', { class: 'home-groups' }, groups.map((group) => this.#groupCard(group)))) : null;
    if (!repositories.length && !groups.length) {
      return h('div', { class: 'empty-state home-search-empty' }, icon('search'), h('strong', {}, `Nothing matches “${this.#query.trim()}”`), 'Search looks at the repositories and groups git-workflow knows about. To add another one, use Open repository.');
    }
    return h(
      'div',
      { class: 'home-sections' },
      groupsFirst ? groupSection : null,
      repositories.length ? this.#section('Repositories', 'search', repositories.length, h('div', { class: 'repo-grid' }, repositories.map((item) => this.#repoCard(item, item.groups?.length ? { label: item.groups.join(', '), labelTitle: 'Groups' } : {})))) : null,
      groupsFirst ? null : groupSection,
    );
  }

  #section(title, iconName, count, ...body) {
    return h('section', { class: 'home-section' }, h('h3', { class: 'home-section-title' }, icon(iconName), title, count ? h('span', { class: 'count-pill' }, count) : null), ...body);
  }

  #repoCard(item, options = {}) {
    return repoCard(this.#app, item, {
      ...options,
      reveal: () => this.#app.call('repositories.reveal', { path: item.path }),
      move: item.missing ? null : { title: this.#app.groups.some((group) => group.repositories.includes(item.path)) ? 'Move to another group' : 'Add to a group', run: (anchor) => this.#app.groupMenu(anchor, item.path) },
      remove: { title: 'Remove from git-workflow…', run: () => this.#app.removeRepository(item.path) },
      missingNote: 'The folder no longer exists. Remove it from git-workflow, or restore the folder.',
    });
  }

  #groupCard(group) {
    const { summary } = group;
    const bar = h(
      'div',
      { class: 'state-bar', title: SEGMENTS.filter((key) => summary[key]).map((key) => `${summary[key]} ${STATES[key].label.toLowerCase()}`).join(', ') },
      summary.total ? SEGMENTS.filter((key) => summary[key]).map((key) => h('span', { class: `seg ${STATES[key].tone}`, style: `flex:${summary[key]}` })) : h('span', { class: 'seg empty', style: 'flex:1' }),
    );
    const issues = summary.attention + summary.error;
    const repositories = group.repositories ?? [];
    const shown = repositories.slice(0, 4);
    return h(
      'div',
      { class: 'home-group', role: 'button', tabindex: '0', title: `Open the ${group.name} group`, onClick: () => this.#app.showGroup(group.name), onKeydown: (event) => (event.key === 'Enter' || event.key === ' ') && (event.preventDefault(), this.#app.showGroup(group.name)) },
      h(
        'div',
        { class: 'home-group-head' },
        h('span', { class: 'group-mark small' }, icon('apps')),
        h('div', { class: 'repo-text' }, h('span', { class: 'repo-name' }, group.name), h('span', { class: 'sub' }, plural(summary.total, 'repository', 'repositories'))),
        issues ? h('span', { class: 'state-pill red' }, h('span', { class: 'dot' }), `${issues} need attention`) : summary.total && summary.clean === summary.total ? h('span', { class: 'state-pill green' }, h('span', { class: 'dot' }), 'All clean') : null,
      ),
      bar,
      shown.length
        ? h(
            'ul',
            { class: 'home-group-repos' },
            shown.map((item) => {
              const state = STATES[item.state] ?? STATES.error;
              return h(
                'li',
                { title: `${item.path}\n${state.label}` },
                h('span', { class: `dot-mark ${state.tone}` }),
                h('span', { class: 'grow' }, item.name),
                item.branch ? h('span', { class: 'branch-name' }, item.branch) : null,
              );
            }),
            repositories.length > shown.length ? h('li', { class: 'more' }, `+${repositories.length - shown.length} more`) : null,
          )
        : h('div', { class: 'home-group-empty' }, 'No repositories yet. Open the group to add some.'),
      h(
        'div',
        { class: 'repo-card-changes' },
        summary.changes ? h('span', { class: 'tag amber' }, `${summary.changes} with changes`) : null,
        summary.sync ? h('span', { class: 'tag accent' }, `${summary.sync} out of sync`) : null,
        summary.missing ? h('span', { class: 'tag' }, `${summary.missing} missing`) : null,
      ),
    );
  }

}
