import { button, h, icon, replace } from '../dom.js';
import { fullDate, plural, timeAgo } from '../format.js';

export const STATES = {
  clean: { label: 'Clean', tone: 'green' },
  changes: { label: 'Changes', tone: 'amber' },
  sync: { label: 'Out of sync', tone: 'accent' },
  attention: { label: 'Needs attention', tone: 'red' },
  missing: { label: 'Folder missing', tone: 'muted' },
  error: { label: 'Unreadable', tone: 'red' },
};

export function changeChips(changes) {
  const chips = [
    changes.conflicted ? h('span', { class: 'tag red' }, plural(changes.conflicted, 'conflict')) : null,
    changes.staged ? h('span', { class: 'tag green' }, `${changes.staged} staged`) : null,
    changes.unstaged ? h('span', { class: 'tag amber' }, `${changes.unstaged} modified`) : null,
    changes.untracked ? h('span', { class: 'tag blue' }, `${changes.untracked} new`) : null,
  ].filter(Boolean);
  return chips.length ? chips : [h('span', { class: 'tag' }, 'No local changes')];
}

export class GroupView {
  #app;
  #overview = null;
  #loadedFor = null;
  #token = 0;

  constructor(app) {
    this.#app = app;
  }

  title() {
    return this.#app.group ?? 'Group';
  }

  invalidate() {
    this.#loadedFor = null;
  }

  async render(root) {
    const name = this.#app.group;
    if (this.#loadedFor !== name || !this.#overview) {
      replace(root, h('div', { class: 'empty-state' }, icon('refresh'), h('strong', {}, 'Reading the repositories…')));
    }
    const token = ++this.#token;
    try {
      const overview = await this.#app.call('groups.overview', { name });
      if (token !== this.#token) return;
      this.#overview = overview;
      this.#loadedFor = name;
    } catch (error) {
      if (token !== this.#token) return;
      replace(root, h('div', { class: 'empty-state' }, icon('alert'), h('strong', {}, 'Could not read the group'), error.message));
      return;
    }
    this.#draw(root);
  }

  #draw(root) {
    const overview = this.#overview;
    const { summary } = overview;
    const current = this.#app.state?.repository.root;
    const canAddCurrent = current && !overview.repositories.some((item) => item.path === current);
    const subtitle = [
      plural(summary.total, 'repository', 'repositories'),
      summary.changes ? `${summary.changes} with changes` : null,
      summary.sync ? `${summary.sync} out of sync` : null,
      summary.attention + summary.error ? `${summary.attention + summary.error} need attention` : null,
      summary.missing ? `${summary.missing} missing` : null,
    ].filter(Boolean).join(' · ');

    const header = h(
      'div',
      { class: 'group-header' },
      h('div', { class: 'group-title' }, h('span', { class: 'group-mark' }, icon('apps')), h('div', {}, h('h2', {}, overview.name), h('div', { class: 'sub' }, subtitle))),
      h(
        'div',
        { class: 'toolbar-right' },
        canAddCurrent ? button(`Add ${this.#app.state.repository.name}`, { iconName: 'plus', onClick: () => this.#app.addToGroup(overview.name, current) }) : null,
        button('Add repositories…', { kind: 'primary', iconName: 'folder', onClick: () => this.#app.chooseGroupRepositories(overview.name) }),
        button('', { kind: 'ghost', iconName: 'edit', title: 'Rename group', onClick: () => this.#app.renameGroup(overview.name) }),
        button('', { kind: 'ghost danger', iconName: 'trash', title: 'Delete group', onClick: () => this.#app.deleteGroup(overview.name) }),
      ),
    );

    const body = overview.repositories.length
      ? h('div', { class: 'repo-grid' }, overview.repositories.map((item) => this.#card(item)))
      : h(
          'div',
          { class: 'empty-state' },
          icon('apps'),
          h('strong', {}, 'This group has no repositories yet'),
          'Add the repositories that make up this application: frontend, backend, services…',
          button('Add repositories…', { kind: 'primary', iconName: 'folder', onClick: () => this.#app.chooseGroupRepositories(overview.name) }),
        );

    const stats = overview.repositories.length
      ? h(
          'div',
          { class: 'group-stats' },
          ['clean', 'changes', 'sync', 'attention', 'missing'].map((key) =>
            h('div', { class: `stat ${STATES[key].tone}` }, h('span', { class: 'stat-value' }, key === 'attention' ? summary.attention + summary.error : summary[key]), h('span', { class: 'stat-label' }, STATES[key].label)),
          ),
        )
      : null;

    replace(root, h('div', { class: 'group-page' }, header, stats, body));
  }

  #card(item) {
    const app = this.#app;
    const group = this.#overview.name;
    const state = STATES[item.state];
    const isCurrent = item.path === app.state?.repository.root;
    const open = () => !item.missing && app.openRepository(item.path);
    const actions = h(
      'div',
      { class: 'repo-card-actions' },
      item.missing || item.error ? null : button(isCurrent ? 'Opened' : 'Open', { small: true, kind: isCurrent ? '' : 'primary', disabled: isCurrent, onClick: (event) => (event.stopPropagation(), open()) }),
      item.missing ? null : button('', { small: true, kind: 'ghost', iconName: 'folder', title: 'Reveal in Finder', onClick: (event) => (event.stopPropagation(), app.call('groups.reveal', { group, path: item.path })) }),
      button('', { small: true, kind: 'ghost danger', iconName: 'close', title: 'Remove from group', onClick: (event) => (event.stopPropagation(), app.removeFromGroup(group, item.path)) }),
    );
    const head = h(
      'div',
      { class: 'repo-card-head' },
      icon('repo', 'repo-icon'),
      h('div', { class: 'repo-text' }, h('span', { class: 'repo-name' }, item.name, isCurrent ? h('span', { class: 'tag accent', style: 'margin-left:8px' }, 'open') : null), h('span', { class: 'repo-path', title: item.path }, item.path)),
      h('span', { class: `state-pill ${state.tone}` }, h('span', { class: 'dot' }), state.label),
    );
    if (item.missing || item.error) {
      return h(
        'div',
        { class: `repo-card ${item.state}` },
        head,
        h('div', { class: 'repo-card-note' }, item.missing ? 'The folder no longer exists. Remove it from the group, or restore the folder.' : item.error),
        actions,
      );
    }
    return h(
      'div',
      { class: `repo-card ${item.state}`, onClick: open, title: isCurrent ? 'This repository is open' : 'Open this repository' },
      head,
      h(
        'div',
        { class: 'repo-card-branch' },
        icon('branch'),
        h('span', { class: 'branch-name' }, item.branch ?? `detached at ${item.head?.slice(0, 7) ?? '—'}`),
        item.upstream ? h('span', { class: 'tag blue' }, item.upstream) : h('span', { class: 'tag' }, item.head ? 'not published' : 'no commits'),
        item.ahead ? h('span', { class: 'tag accent', title: 'Commits to push' }, `↑${item.ahead}`) : null,
        item.behind ? h('span', { class: 'tag amber', title: 'Commits to pull (as of the last fetch)' }, `↓${item.behind}`) : null,
      ),
      item.operation ? h('div', { class: 'repo-card-note warn' }, icon('alert'), `A ${item.operation} is in progress.`) : null,
      h('div', { class: 'repo-card-changes' }, changeChips(item.changes), item.stashes ? h('span', { class: 'tag violet' }, plural(item.stashes, 'stash', 'stashes')) : null, item.registered ? null : h('span', { class: 'tag', title: 'Not registered with git-workflow' }, 'not registered')),
      item.lastCommit
        ? h(
            'div',
            { class: 'repo-card-commit' },
            h('div', { class: 'list-title', title: item.lastCommit.subject }, item.lastCommit.subject),
            h('div', { class: 'list-meta' }, h('span', { class: 'sha' }, item.lastCommit.short), h('span', {}, item.lastCommit.author), h('span', { title: fullDate(item.lastCommit.date) }, timeAgo(item.lastCommit.date))),
          )
        : h('div', { class: 'repo-card-commit' }, h('div', { class: 'list-meta' }, 'No commits yet')),
      actions,
    );
  }
}
