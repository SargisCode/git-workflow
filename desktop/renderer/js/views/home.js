import { button, h, icon, replace } from '../dom.js';
import { fullDate, plural, timeAgo } from '../format.js';
import { STATES, changeChips } from './group.js';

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

  constructor(app) {
    this.#app = app;
  }

  title() {
    return 'Home';
  }

  invalidate() {
    this.#data = null;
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
    const header = h(
      'div',
      { class: 'group-header' },
      h(
        'div',
        { class: 'group-title' },
        h('span', { class: 'group-mark home-mark' }, icon('home')),
        h(
          'div',
          {},
          h('h2', {}, name ? `${greeting()}, ${name}` : 'Home'),
          h(
            'div',
            { class: 'sub' },
            [plural(data.totals.repositories, 'repository', 'repositories'), plural(data.totals.groups, 'group'), data.totals.attention ? `${data.totals.attention} need attention` : 'nothing needs attention'].join(' · '),
          ),
        ),
      ),
      h('div', { class: 'toolbar-right' }, button('New group…', { iconName: 'apps', onClick: () => app.newGroup() }), button('Clone…', { iconName: 'fetch', onClick: () => app.command('clone') }), button('Open repository…', { kind: 'primary', iconName: 'folder', onClick: () => app.command('open') })),
    );
    if (nothing) {
      replace(
        root,
        h(
          'div',
          { class: 'group-page' },
          header,
          h(
            'div',
            { class: 'empty-state home-empty' },
            icon('folder'),
            h('strong', {}, 'No repositories yet'),
            'Open a folder that contains a Git repository, or create a group for the repositories of one application.',
            h('div', { class: 'toolbar-right' }, button('Open repository…', { kind: 'primary', iconName: 'folder', onClick: () => app.command('open') }), button('Clone a repository…', { iconName: 'fetch', onClick: () => app.command('clone') }), button('New group…', { iconName: 'apps', onClick: () => app.newGroup() })),
          ),
        ),
      );
      return;
    }
    const stats = h(
      'div',
      { class: 'group-stats' },
      [
        ['Repositories', data.totals.repositories, 'accent'],
        ['Groups', data.totals.groups, 'violet'],
        ['With changes', data.totals.changes, 'amber'],
        ['Need attention', data.totals.attention, data.totals.attention ? 'red' : 'green'],
      ].map(([label, value, tone]) => h('div', { class: `stat ${tone}` }, h('span', { class: 'stat-value' }, value), h('span', { class: 'stat-label' }, label))),
    );
    replace(
      root,
      h(
        'div',
        { class: 'group-page home-page' },
        header,
        stats,
        data.attention.length ? this.#section('Needs attention', 'alert', h('div', { class: 'card home-list' }, data.attention.map((item) => this.#attentionRow(item)))) : null,
        this.#section(
          'Groups',
          'apps',
          data.groups.length
            ? h('div', { class: 'home-groups' }, data.groups.map((group) => this.#groupCard(group)))
            : h('button', { type: 'button', class: 'home-create', onClick: () => app.newGroup() }, icon('plus'), h('div', {}, h('strong', {}, 'Create a group'), h('div', { class: 'sub' }, 'Collect the repositories of one application to see them together.'))),
          data.groupsError ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, data.groupsError.message)) : null,
        ),
        data.recent.length ? this.#section('Recent repositories', 'history', h('div', { class: 'card home-list' }, data.recent.map((item) => this.#repoRow(item)))) : null,
        data.registered.length ? this.#section('Registered repositories', 'check', h('div', { class: 'card home-list' }, data.registered.map((item) => this.#repoRow(item, item.registration)))) : null,
      ),
    );
  }

  #section(title, iconName, ...body) {
    return h('section', { class: 'home-section' }, h('h3', { class: 'home-section-title' }, icon(iconName), title), ...body);
  }

  #groupCard(group) {
    const { summary } = group;
    const bar = h(
      'div',
      { class: 'state-bar', title: SEGMENTS.filter((key) => summary[key]).map((key) => `${summary[key]} ${STATES[key].label.toLowerCase()}`).join(', ') },
      summary.total ? SEGMENTS.filter((key) => summary[key]).map((key) => h('span', { class: `seg ${STATES[key].tone}`, style: `flex:${summary[key]}` })) : h('span', { class: 'seg empty', style: 'flex:1' }),
    );
    const issues = summary.attention + summary.error;
    return h(
      'button',
      { type: 'button', class: 'home-group', onClick: () => this.#app.showGroup(group.name) },
      h('div', { class: 'home-group-head' }, h('span', { class: 'group-mark small' }, icon('apps')), h('div', { class: 'repo-text' }, h('span', { class: 'repo-name' }, group.name), h('span', { class: 'sub' }, plural(summary.total, 'repository', 'repositories')))),
      bar,
      h(
        'div',
        { class: 'repo-card-changes' },
        summary.total === 0 ? h('span', { class: 'tag' }, 'Empty') : null,
        issues ? h('span', { class: 'tag red' }, `${issues} need attention`) : null,
        summary.changes ? h('span', { class: 'tag amber' }, `${summary.changes} with changes`) : null,
        summary.sync ? h('span', { class: 'tag accent' }, `${summary.sync} out of sync`) : null,
        summary.missing ? h('span', { class: 'tag' }, `${summary.missing} missing`) : null,
        summary.total && summary.clean === summary.total ? h('span', { class: 'tag green' }, 'All clean') : null,
      ),
    );
  }

  #attentionRow(item) {
    const state = STATES[item.state] ?? STATES.sync;
    const tone = item.state === 'sync' ? 'accent' : state.tone === 'muted' ? '' : state.tone;
    return h(
      'div',
      { class: 'list-row home-row' },
      icon('repo', 'repo-icon'),
      h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, item.name), h('div', { class: 'list-meta' }, h('span', { class: 'home-path', title: item.path }, item.path))),
      h('div', { class: 'home-reasons' }, item.reasons.map((reason) => h('span', { class: `tag ${tone}` }, reason))),
      item.missing || item.error ? null : this.#openButton(item),
      this.#removeButton(item),
    );
  }

  #repoRow(item, registration) {
    const state = STATES[item.state];
    const current = item.path === this.#app.state?.repository.root;
    return h(
      'div',
      {
        class: `list-row home-row${current ? ' active' : ''}${item.missing ? ' missing' : ''}`,
        title: item.missing ? 'The folder no longer exists' : current ? 'This repository is open' : 'Open this repository',
        onClick: () => !item.missing && !current && this.#app.openRepository(item.path),
      },
      icon('repo', 'repo-icon'),
      h(
        'div',
        { class: 'list-main' },
        h('div', { class: 'list-title' }, item.name, current ? h('span', { class: 'tag accent', style: 'margin-left:8px' }, 'open') : null),
        h(
          'div',
          { class: 'list-meta' },
          item.branch ? h('span', { class: 'branch-name' }, icon('branch'), item.branch) : null,
          item.lastCommit ? h('span', { title: fullDate(item.lastCommit.date) }, `${item.lastCommit.subject} · ${timeAgo(item.lastCommit.date)}`) : null,
          registration ? h('span', { class: 'mono' }, registration) : null,
          h('span', { class: 'home-path', title: item.path }, item.path),
        ),
      ),
      item.changes ? h('div', { class: 'home-reasons' }, changeChips(item.changes)) : null,
      h('span', { class: `state-pill ${state.tone}` }, h('span', { class: 'dot' }), state.label),
      this.#removeButton(item),
    );
  }

  #removeButton(item) {
    return button('', { small: true, kind: 'ghost danger row-remove', iconName: 'trash', title: 'Remove from git-workflow…', onClick: (event) => (event.stopPropagation(), this.#app.removeRepository(item.path)) });
  }

  #openButton(item) {
    const current = item.path === this.#app.state?.repository.root;
    return button(current ? 'Opened' : 'Open', { small: true, kind: current ? '' : 'primary', disabled: current, onClick: (event) => (event.stopPropagation(), this.#app.openRepository(item.path)) });
  }
}
