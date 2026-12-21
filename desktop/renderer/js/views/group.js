import { button, h, icon, replace } from '../dom.js';
import { colorFor, initials, plural } from '../format.js';
import { draggableRepository, groupTarget } from '../group-drop.js';
import { GroupTools } from '../group-tools.js';
import { STATES, changeChips, repoCard } from '../repo-card.js';
import { menu, menuButton } from '../workspace/widgets.js';

export { STATES, changeChips };

export class GroupView {
  #app;
  #overview = null;
  #loadedFor = null;
  #token = 0;
  #tools;

  constructor(app) {
    this.#app = app;
    this.#tools = new GroupTools(app);
  }

  title() {
    return this.#app.group ?? 'Group';
  }

  trail() {
    return [{ label: 'Git', run: () => this.#app.show('home') }];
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
      summary.forecast ? `${summary.forecast} will conflict with their main branch` : null,
    ].filter(Boolean).join(' · ');

    const header = h(
      'div',
      { class: 'hero group-hero' },
      h('div', { class: 'group-title' }, h('span', { class: 'group-mark monogram', style: `--tile:${colorFor(overview.name)}` }, initials(overview.name)), h('div', { class: 'hero-text' }, h('h2', {}, overview.name), h('div', { class: 'sub' }, subtitle))),
      h(
        'div',
        { class: 'toolbar-right' },
        overview.repositories.length ? button('Run…', { iconName: 'play', title: 'Run an operation in every repository of the group', onClick: (event) => menu(event.currentTarget, this.#tools.menu(overview.name).map((item) => ({ ...item, run: () => item.run().then(() => this.invalidate()) }))) }) : null,
        button('Add repositories…', { kind: 'primary', iconName: 'folder', onClick: () => this.#app.chooseGroupRepositories(overview.name) }),
        this.#more(overview, canAddCurrent ? current : null),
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
          h(
            'div',
            { class: 'empty-actions' },
            button('Clone…', { iconName: 'fetch', onClick: () => this.#app.cloneRepository('', { group: overview.name }) }),
            button('Add repositories…', { kind: 'primary', iconName: 'folder', onClick: () => this.#app.chooseGroupRepositories(overview.name) }),
          ),
        );

    const stats = overview.repositories.length
      ? h(
          'div',
          { class: 'hero-stats group-strip' },
          ['clean', 'changes', 'sync', 'attention', 'missing'].map((key) =>
            h('div', { class: `hero-stat ${STATES[key].tone}` }, h('span', { class: 'stat-value' }, key === 'attention' ? summary.attention + summary.error : summary[key]), h('span', { class: 'stat-label' }, STATES[key].label)),
          ),
        )
      : null;

    replace(root, h('div', { class: 'group-page' }, this.#strip(), header, stats, body));
  }

  #strip() {
    const app = this.#app;
    if (app.groups.length < 2) return null;
    const names = app.groups.map((group) => groupTarget(app, h('button', { type: 'button', class: `group-chip ${group.name === app.group ? 'active' : ''}`, 'aria-current': group.name === app.group ? 'page' : null, onClick: () => app.showGroup(group.name) }, icon('apps'), group.name, h('span', { class: 'badge' }, group.repositories.length)), group));
    return h('nav', { class: 'group-strip-nav', 'aria-label': 'Groups' }, names, button('', { small: true, kind: 'ghost', iconName: 'plus', title: 'New group', onClick: () => app.newGroup() }));
  }

  #more({ name, repositories }, current) {
    const app = this.#app;
    const node = menuButton('More for this group', () => [
      current ? { label: `Add ${app.state.repository.name}`, icon: 'plus', run: () => app.addToGroup(name, current) } : null,
      { label: 'Clone into this group…', icon: 'fetch', run: () => app.cloneRepository('', { group: name }) },
      repositories.length ? { label: 'Commits', icon: 'history', run: () => this.#tools.commits(name) } : null,
      repositories.length > 1 ? { label: 'Dependencies', icon: 'apps', run: () => this.#tools.dependencies(name).then(() => app.refresh()) } : null,
      '-',
      app.groups.length > 1 ? { label: 'Change position…', icon: 'move', run: () => app.moveGroupMenu(node, name) } : null,
      { label: 'Rename…', icon: 'edit', run: () => app.renameGroup(name) },
      { label: 'Delete…', icon: 'trash', danger: true, run: () => app.deleteGroup(name) },
    ].filter(Boolean));
    return node;
  }

  #card(item) {
    const app = this.#app;
    const group = this.#overview.name;
    const card = repoCard(app, item, {
      reveal: () => app.call('groups.reveal', { group, path: item.path }),
      remove: { icon: 'close', title: 'Remove from group', run: () => app.removeFromGroup(group, item.path) },
      move: app.groups.length > 1 ? { title: 'Move to another group', run: (anchor) => app.moveRepositoryMenu(anchor, group, item.path) } : null,
      missingNote: 'The folder no longer exists. Remove it from the group, or restore the folder.',
    });
    if (app.groups.length > 1) {
      card.title = [card.title, 'Drag onto another group above to move it there'].filter(Boolean).join('. ');
      draggableRepository(card, group, item.path);
    }
    return card;
  }
}
