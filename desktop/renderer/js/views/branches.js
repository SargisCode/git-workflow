import { BranchDetails } from '../branch-details.js';
import { BranchGraph } from '../branch-graph.js';
import { button, h, icon, replace } from '../dom.js';
import { fullDate, plural, timeAgo } from '../format.js';

function tracking(branch) {
  if (!branch.upstream) return h('span', { class: 'tag' }, 'local only');
  if (branch.gone) return h('span', { class: 'tag amber', title: `${branch.upstream} was deleted on the remote` }, 'upstream gone');
  return [
    h('span', { class: 'tag blue' }, branch.upstream),
    branch.ahead ? h('span', { class: 'tag accent', title: 'Commits to push' }, `↑${branch.ahead}`) : null,
    branch.behind ? h('span', { class: 'tag amber', title: 'Commits to pull' }, `↓${branch.behind}`) : null,
  ];
}

function folderTree(items, nameOf) {
  const root = { folders: new Map(), leaves: [] };
  for (const item of items) {
    const parts = nameOf(item).split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), leaves: [] });
      node = node.folders.get(part);
    }
    node.leaves.push({ item, label: parts.at(-1) });
  }
  return root;
}

function countLeaves(folder) {
  let count = folder.leaves.length;
  for (const child of folder.folders.values()) count += countLeaves(child);
  return count;
}

export class BranchesView {
  #app;
  #filter = '';
  #mode = localStorage.getItem('branchMode') === 'folders' ? 'folders' : 'tree';
  #collapsed = new Set();
  #tree = null;
  #token = 0;
  #container = null;
  #zoom = Number(localStorage.getItem('branchZoom')) || null;
  #remoteZoom = Number(localStorage.getItem('branchRemoteZoom')) || null;

  constructor(app) {
    this.#app = app;
  }

  title() {
    return 'Branches';
  }

  async render(root) {
    const filterInput = h('input', {
      type: 'text',
      class: 'filter',
      placeholder: 'Filter branches',
      value: this.#filter,
      onInput: (event) => {
        this.#filter = event.target.value;
        this.#draw();
      },
    });
    const modes = h(
      'div',
      { class: 'segmented', role: 'tablist' },
      [
        ['tree', 'Tree', 'Each branch under the branch it was created from'],
        ['folders', 'Folders', 'Group branches by the folders in their names (feature/, fix/…)'],
      ].map(([mode, label, title]) =>
        h(
          'button',
          {
            type: 'button',
            class: mode === this.#mode ? 'active' : '',
            title,
            onClick: () => {
              this.#mode = mode;
              localStorage.setItem('branchMode', mode);
              for (const node of modes.children) node.classList.toggle('active', node.textContent === label);
              this.#draw();
            },
          },
          label,
        ),
      ),
    );
    this.#container = h('div', { class: 'branch-sections' });
    const subtitle = h('div', { class: 'sub' }, `${this.#app.branches.local.length} on this machine`);
    replace(
      root,
      h(
        'div',
        { class: 'branches' },
        h(
          'div',
          { class: 'section-head' },
          h('div', {}, h('h2', {}, 'Local branches'), subtitle),
          h('div', { class: 'toolbar-right' }, modes, filterInput, button('New branch', { kind: 'primary', iconName: 'plus', onClick: () => this.#app.command('new-branch') })),
        ),
        this.#container,
      ),
    );
    if (this.#tree) this.#draw();
    else replace(this.#container, h('div', { class: 'card' }, h('div', { class: 'diff-note' }, 'Working out how the branches relate…')));
    const token = ++this.#token;
    try {
      const tree = await this.#app.call('branchTree');
      if (token !== this.#token) return;
      this.#tree = tree;
    } catch (error) {
      if (token !== this.#token) return;
      this.#app.error(error);
      if (!this.#tree) replace(this.#container, h('div', { class: 'card' }, h('div', { class: 'diff-note' }, error.message)));
      return;
    }
    this.#draw();
  }

  openDetails(name) {
    if (this.#app.newRemote.delete(name)) this.#draw();
    return new BranchDetails(this.#app).open(name);
  }

  #moreItems(name, { remote }) {
    const app = this.#app;
    const current = app.state?.repository.branch;
    const other = current && name !== current;
    const stacked = !remote && (app.stackActions.memberOf(name) || app.stackActions.childrenOf(name).length);
    return [
      other ? { icon: 'pull', label: `Merge into ${current}…`, run: () => app.git.merge(name) } : null,
      other ? { icon: 'branch', label: `Rebase ${current} onto this…`, run: () => app.git.rebase(name) } : null,
      remote ? null : { icon: 'branch', label: app.stackActions.memberOf(name) ? 'Change stack parent…' : 'Stack on another branch…', run: () => app.stackActions.setParent(name) },
      stacked ? { icon: 'refresh', label: 'Restack…', run: () => app.stackActions.restack(name) } : null,
      remote ? { icon: 'trash', label: 'Delete on remote…', danger: true, run: () => app.git.deleteRemoteBranch(name) } : null,
    ].filter(Boolean);
  }

  fetchStatusChanged() {
    if (this.#container?.isConnected && this.#tree) this.#draw();
  }

  #fetchLine() {
    const app = this.#app;
    const status = app.fetchStatus;
    const last = status.lastFetched ?? this.#tree?.lastFetched ?? null;
    const text = status.running
      ? h('span', { class: 'fetch-state running' }, h('span', { class: 'spin-dot' }), 'Checking the remote for new branches…')
      : status.error
        ? h('span', { class: 'fetch-state bad', title: status.error }, icon('alert'), `Could not reach the remote${last ? ` · last updated ${timeAgo(Math.round(last / 1000))}` : ''}`)
        : h('span', { class: 'fetch-state' }, last ? `Updated ${timeAgo(Math.round(last / 1000))}` : 'Never fetched');
    const toggle = h('input', { type: 'checkbox', checked: app.autoFetch, onChange: (event) => app.setAutoFetch(event.target.checked) });
    return h(
      'div',
      { class: 'fetch-line' },
      text,
      h('label', { class: 'check', title: 'Fetch in the background every 5 minutes, when the window gets focus, and when you open Branches' }, toggle, 'Check automatically'),
      button('Fetch now', { small: true, iconName: 'fetch', disabled: status.running, onClick: () => app.fetchNow() }),
    );
  }

  #query() {
    return this.#filter.trim().toLowerCase();
  }

  #draw() {
    if (!this.#tree || !this.#container) return;
    const { nodes, remote, remoteNodes } = this.#tree;
    const query = this.#query();
    const local = this.#mode === 'tree' ? this.#graph(nodes, query) : this.#folders(nodes, query, (node) => node.name, (leaf) => this.#localRow(leaf.item, leaf.label));
    const remoteMatches = remote.filter((branch) => !query || branch.name.toLowerCase().includes(query));
    const tracked = new Set(nodes.map((node) => node.upstream).filter(Boolean));
    const localNames = new Set(nodes.map((node) => node.name));
    replace(
      this.#container,
      h('section', {}, this.#mode === 'tree' ? local : h('div', { class: 'card tree-card' }, local ?? h('div', { class: 'diff-note' }, 'No branch matches the filter.'))),
      h(
        'section',
        {},
        h(
          'div',
          { class: 'section-head' },
          h(
            'div',
            {},
            h('h2', {}, 'Remote branches', this.#app.newRemote.size ? h('span', { class: 'tag green new-count' }, `${this.#app.newRemote.size} new`) : null),
            h('div', { class: 'sub' }, this.#mode === 'tree' ? 'Each under the remote branch it came from: as recorded for its local branch, otherwise worked out from history.' : 'Grouped by remote.'),
          ),
          this.#fetchLine(),
        ),
        remote.length && this.#mode === 'tree'
          ? this.#remoteGraph(remoteNodes, localNames, query)
          : remote.length
          ? h(
              'div',
              { class: 'card tree-card' },
              remoteMatches.length
                ? this.#folders(remoteMatches, query, (branch) => branch.name, (leaf) => this.#remoteRow(leaf.item, leaf.label, tracked, localNames), 'remote:')
                : h('div', { class: 'diff-note' }, 'No remote branch matches the filter.'),
            )
          : h('div', { class: 'card' }, h('div', { class: 'diff-note' }, 'No remote branches. Fetch, or push a branch to create one.')),
      ),
    );
  }

  #remoteGraph(remoteNodes, localNames, query) {
    const app = this.#app;
    return new BranchGraph({
      nodes: remoteNodes.map((node) => (this.#app.newRemote.has(node.name) ? { ...node, isNew: true } : node)),
      collapsed: this.#collapsed,
      query,
      zoom: this.#remoteZoom,
      legend: false,
      onOpen: (name) => this.openDetails(name),
      onBranchFrom: (name) => app.newBranch({ from: name }),
      moreItems: (node) => this.#moreItems(node.name, { remote: true }),
      onSwitch: (name) => {
        const node = remoteNodes.find((entry) => entry.name === name);
        const local = node && localNames.has(node.short) ? node.short : null;
        app.act(() => app.call('switchBranch', { name: local ?? name }), local ? 'Switched.' : 'Checked out.');
      },
      onToggle: (name) => this.#toggle(name),
      onZoom: (zoom) => {
        this.#remoteZoom = zoom;
        localStorage.setItem('branchRemoteZoom', String(zoom));
      },
    }).render();
  }

  #graph(nodes, query) {
    const app = this.#app;
    if (!nodes.length) return h('div', { class: 'card' }, h('div', { class: 'diff-note' }, 'No local branches yet: make the first commit.'));
    return new BranchGraph({
      nodes: nodes.map((node) => {
        const member = app.stackActions.memberOf(node.name);
        return member ? { ...node, stackParent: member.parent } : node;
      }),
      collapsed: this.#collapsed,
      query,
      zoom: this.#zoom,
      onOpen: (name) => this.openDetails(name),
      onBranchFrom: (name) => app.newBranch({ from: name }),
      moreItems: (node) => this.#moreItems(node.name, { remote: false }),
      onSwitch: (name) => app.act(() => app.call('switchBranch', { name }), 'Switched.'),
      onToggle: (name) => this.#toggle(name),
      onZoom: (zoom) => {
        this.#zoom = zoom;
        localStorage.setItem('branchZoom', String(zoom));
      },
    }).render();
  }

  #folders(items, query, nameOf, leafRow, prefix = 'local:') {
    const matches = items.filter((item) => !query || nameOf(item).toLowerCase().includes(query));
    if (!matches.length) return null;
    const tree = folderTree(matches, nameOf);
    const build = (folder, path, depth) => [
      ...[...folder.folders.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, child]) => {
          const key = `${prefix}${path}${name}/`;
          const collapsed = !query && this.#collapsed.has(key);
          return h(
            'li',
            { class: `tree-node${depth === 0 ? ' root' : ''}` },
            h(
              'div',
              { class: 'tree-row folder-row', onClick: () => this.#toggle(key) },
              h('span', { class: `tree-toggle${collapsed ? ' collapsed' : ''}` }, icon('chevron')),
              icon('folder', 'tree-icon'),
              h('span', { class: 'tree-name' }, `${name}/`),
              h('span', { class: 'count-muted' }, countLeaves(child)),
            ),
            collapsed ? null : h('ul', { class: 'tree-children' }, build(child, `${path}${name}/`, depth + 1)),
          );
        }),
      ...folder.leaves.sort((a, b) => a.label.localeCompare(b.label)).map((leaf) => h('li', { class: `tree-node${depth === 0 ? ' root' : ''}` }, leafRow(leaf))),
    ];
    return h('ul', { class: 'tree' }, build(tree, '', 0));
  }

  #toggle(key) {
    if (this.#collapsed.has(key)) this.#collapsed.delete(key);
    else this.#collapsed.add(key);
    this.#draw();
  }

  #localRow(branch, label, { children = 0, collapsed = false, toggle = null } = {}) {
    const app = this.#app;
    const switchTo = () => app.act(() => app.call('switchBranch', { name: branch.name }), 'Switched.');
    const parentNote = branch.parent ? `${branch.parentSource === 'reflog' ? 'Created' : 'Probably created'} from ${branch.parent}` : branch.isDefault ? 'Default branch' : 'No parent branch found';
    return h(
      'div',
      {
        class: `tree-row branch-row${branch.current ? ' active' : ''}`,
        title: `${branch.name}\n${parentNote}`,
        onClick: () => this.openDetails(branch.name),
        onDblclick: (event) => {
          event.preventDefault();
          if (!branch.current) switchTo();
        },
      },
      toggle
        ? h('button', { type: 'button', class: `tree-toggle${collapsed ? ' collapsed' : ''}`, title: collapsed ? `Show ${plural(children, 'branch', 'branches')}` : 'Hide child branches', onClick: (event) => (event.stopPropagation(), toggle()) }, icon('chevron'))
        : h('span', { class: 'tree-toggle placeholder' }),
      branch.current ? h('span', { class: 'tree-icon current-mark', title: 'Current branch' }, icon('check')) : icon(branch.isDefault ? 'home' : 'branch', 'tree-icon'),
      h(
        'div',
        { class: 'list-main' },
        h(
          'div',
          { class: 'list-title' },
          h('span', { class: 'branch-name' }, label),
          branch.isDefault ? h('span', { class: 'tag violet' }, 'default') : null,
          branch.aheadOfParent ? h('span', { class: 'tag accent', title: `${plural(branch.aheadOfParent, 'commit')} not on ${branch.parent}` }, `+${branch.aheadOfParent}`) : null,
          collapsed && children ? h('span', { class: 'tag' }, plural(children, 'child', 'children')) : null,
        ),
        h('div', { class: 'list-meta' }, h('span', { class: 'sha' }, branch.sha), h('span', {}, branch.subject), h('span', { title: fullDate(branch.date) }, timeAgo(branch.date))),
      ),
      tracking(branch),
      h(
        'span',
        { class: 'row-actions' },
        branch.current ? null : button('Switch', { small: true, onClick: (event) => (event.stopPropagation(), switchTo()) }),
        button('', { small: true, kind: 'ghost', iconName: 'plus', title: `New branch from ${branch.name}`, onClick: (event) => (event.stopPropagation(), app.newBranch({ from: branch.name })) }),
        button('', { small: true, kind: 'ghost', iconName: 'edit', title: 'Rename', onClick: (event) => (event.stopPropagation(), app.renameBranch(branch.name)) }),
        branch.current ? null : button('', { small: true, kind: 'ghost danger', iconName: 'trash', title: 'Delete', onClick: (event) => (event.stopPropagation(), app.deleteBranch(branch.name)) }),
      ),
    );
  }

  #remoteRow(branch, label, tracked, localNames) {
    const app = this.#app;
    const localName = branch.name.slice(branch.remote.length + 1);
    return h(
      'div',
      { class: 'tree-row branch-row', title: branch.name, onClick: () => this.openDetails(branch.name) },
      h('span', { class: 'tree-toggle placeholder' }),
      icon('fetch', 'tree-icon'),
      h(
        'div',
        { class: 'list-main' },
        h('div', { class: 'list-title' }, h('span', { class: 'branch-name' }, label)),
        h('div', { class: 'list-meta' }, h('span', { class: 'sha' }, branch.sha), h('span', {}, branch.subject), h('span', { title: fullDate(branch.date) }, timeAgo(branch.date))),
      ),
      this.#app.newRemote.has(branch.name) ? h('span', { class: 'tag green' }, 'new') : null,
      tracked.has(branch.name) ? h('span', { class: 'tag' }, 'tracked') : null,
      h(
        'span',
        { class: 'row-actions' },
        localNames.has(localName) ? null : button('Check out', { small: true, onClick: (event) => (event.stopPropagation(), app.act(() => app.call('switchBranch', { name: branch.name }), 'Checked out.')) }),
        button('', { small: true, kind: 'ghost', iconName: 'plus', title: `New branch from ${branch.name}`, onClick: (event) => (event.stopPropagation(), app.newBranch({ from: branch.name })) }),
      ),
    );
  }
}
