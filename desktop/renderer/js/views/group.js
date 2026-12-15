import { button, h, icon, replace } from '../dom.js';
import { colorFor, initials, plural } from '../format.js';
import { GroupTools } from '../group-tools.js';
import { popover } from '../ui.js';
import { STATES, changeChips, repoCard } from '../repo-card.js';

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
      h('div', { class: 'group-title' }, h('span', { class: 'group-mark monogram', style: `--tile:${colorFor(overview.name)}` }, initials(overview.name)), h('div', { class: 'hero-text' }, h('span', { class: 'hero-eyebrow' }, 'Group'), h('h2', {}, overview.name), h('div', { class: 'sub' }, subtitle))),
      h(
        'div',
        { class: 'toolbar-right' },
        overview.repositories.length
          ? button('Run…', {
              iconName: 'refresh',
              title: 'Run an operation in every repository of the group',
              onClick: (event) => {
                const anchor = event.currentTarget;
                popover(anchor, (node, close) =>
                  node.append(h('div', { class: 'popover-list' }, this.#tools.menu(overview.name).map((item) => h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), item.run().then(() => this.invalidate())) }, icon(item.icon), h('span', { class: 'grow' }, item.label))))),
                );
              },
            })
          : null,
        overview.repositories.length ? button('Commits', { iconName: 'history', onClick: () => this.#tools.commits(overview.name) }) : null,
        overview.repositories.length > 1 ? button('Dependencies', { iconName: 'apps', onClick: () => this.#tools.dependencies(overview.name).then(() => this.#app.refresh()) }) : null,
        canAddCurrent ? button(`Add ${this.#app.state.repository.name}`, { iconName: 'plus', onClick: () => this.#app.addToGroup(overview.name, current) }) : null,
        button('Clone…', { iconName: 'fetch', title: 'Clone a repository into this group', onClick: () => this.#app.cloneRepository('', { group: overview.name }) }),
        button('Add repositories…', { kind: 'primary', iconName: 'folder', onClick: () => this.#app.chooseGroupRepositories(overview.name) }),
        this.#app.groups.length > 1 ? button('', { kind: 'ghost', iconName: 'move', title: 'Move group', onClick: (event) => this.#app.moveGroupMenu(event.currentTarget, overview.name) }) : null,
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

    replace(root, h('div', { class: 'group-page' }, header, stats, body));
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
      card.draggable = true;
      card.title = [card.title, 'Drag onto a group on the left to move it there'].filter(Boolean).join('. ');
      card.addEventListener('dragstart', (event) => {
        event.dataTransfer.setData('application/x-git-workflow-repository', JSON.stringify({ group, path: item.path }));
        event.dataTransfer.effectAllowed = 'copyMove';
        document.body.classList.add('dragging-repository');
      });
      card.addEventListener('dragend', () => document.body.classList.remove('dragging-repository'));
    }
    return card;
  }

}
