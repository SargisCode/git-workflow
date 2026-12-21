import { button, h, icon, replace } from '../dom.js';
import { fullDate, plural, timeAgo } from '../format.js';
import { confirm, dialog } from '../ui.js';
import { pageBar } from '../workspace/view.js';
import { empty, iconButton, loading, panel, table } from '../workspace/widgets.js';

const remoteName = (remotes) => (remotes.includes('origin') ? 'origin' : remotes[0] ?? null);

function counts(files) {
  return {
    conflicted: files.filter((file) => file.conflicted).length,
    staged: files.filter((file) => file.staged).length,
    unstaged: files.filter((file) => file.unstaged && !file.conflicted && file.kind !== 'untracked').length,
    untracked: files.filter((file) => file.kind === 'untracked').length,
  };
}

class GitPage {
  app;
  #token = 0;

  constructor(app) {
    this.app = app;
  }

  async render(root) {
    if (!root.querySelector(`.${this.name}`)) replace(root, h('div', { class: `page ${this.name}` }, loading()));
    const token = ++this.#token;
    let data;
    try {
      data = await this.load();
    } catch (error) {
      if (token === this.#token) replace(root, h('div', { class: `page ${this.name}` }, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message))));
      return;
    }
    if (token !== this.#token || this.app.activeView !== this) return;
    const page = root.querySelector(`.${this.name}`) ?? h('div', { class: `page ${this.name}` });
    const scroll = page.scrollTop;
    replace(page, this.draw(data, () => this.render(root)));
    if (!page.isConnected) replace(root, page);
    page.scrollTop = scroll;
  }
}

export class RepositoryView extends GitPage {
  name = 'repository-page';

  title() {
    return this.app.state?.repository.name ?? 'Repository';
  }

  async load() {
    const [last, remotes] = await Promise.all([this.app.call('lastCommit').catch(() => null), this.app.call('remotes').catch(() => [])]);
    return { last, remotes };
  }

  draw({ last, remotes }) {
    const app = this.app;
    const { repository, files, push } = app.state;
    const change = counts(files);
    const ahead = push.available ? push.ahead ?? 0 : 0;
    const behind = repository.behind ?? 0;
    const clean = !files.length;
    return [
      this.#notice(),
      pageBar(h('span', { class: 'selectable ellipsis', title: repository.root }, repository.root), button('Show in file manager', { iconName: 'folder', onClick: () => app.call('shell.reveal') }), button('Open changes', { kind: 'primary', iconName: 'changes', onClick: () => app.show('changes') })),
      h(
        'div',
        { class: 'metric-row' },
        this.#metric('Branch', repository.branch ?? `detached at ${repository.head?.slice(0, 7) ?? '—'}`, 'branch', repository.upstream ? `Tracks ${repository.upstream}` : 'No upstream'),
        this.#metric('Working tree', clean ? 'Clean' : plural(files.length, 'change'), clean ? 'circleCheck' : 'changes', clean ? 'Nothing to commit' : [change.staged ? `${change.staged} staged` : null, change.unstaged ? `${change.unstaged} modified` : null, change.untracked ? `${change.untracked} new` : null, change.conflicted ? `${change.conflicted} in conflict` : null].filter(Boolean).join(', ')),
        this.#metric('Outgoing', String(ahead), 'push', ahead ? `To push to ${push.destination ?? repository.upstream}` : 'Nothing to push'),
        this.#metric('Incoming', String(behind), 'pull', repository.lastFetched ? `As of the fetch ${timeAgo(repository.lastFetched / 1000)}` : 'Not fetched yet'),
      ),
      h(
        'div',
        { class: 'two-columns' },
        panel('Latest commit', 'commit', button('History', { small: true, kind: 'ghost', onClick: () => app.show('history') }), last ? h('div', { class: 'ws-row' }, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, last.subject), h('span', { class: 'ws-sub' }, [last.author, last.date ? timeAgo(last.date) : null].filter(Boolean).join(', '))), h('code', { class: 'sha', title: last.date ? fullDate(last.date) : null }, last.short ?? last.sha?.slice(0, 7))) : h('div', { class: 'ws-none' }, 'No commits yet.')),
        panel('Remotes', 'remote', button('Manage', { small: true, kind: 'ghost', onClick: () => app.show('remotes') }), remotes.length ? remotes.map((remote) => h('div', { class: 'ws-row' }, h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, remote.name), h('code', { class: 'ws-sub ellipsis selectable' }, remote.fetchUrl ?? '—')))) : h('div', { class: 'ws-none' }, 'No remote. Add one to push and pull.')),
      ),
    ];
  }

  #notice() {
    const { app } = this;
    const { registered, mode } = app.state.repository;
    if (registered || mode !== 'configured') return null;
    return h('div', { class: 'banner info' }, icon('info'), h('span', { class: 'grow' }, 'This repository uses the default rules. Register it to commit here and to give it its own components and rules.'), button('Register', { small: true, onClick: () => app.act(() => app.call('session.register'), 'Registered.') }));
  }

  #metric(label, value, iconName, detail) {
    return h('div', { class: 'metric' }, h('span', { class: 'metric-label' }, icon(iconName), label), h('strong', { class: 'metric-value ellipsis', title: value }, value), h('span', { class: 'ws-sub ellipsis', title: detail }, detail));
  }
}

export class TagsView extends GitPage {
  name = 'tags-page';

  title() {
    return 'Tags';
  }

  load() {
    return this.app.call('tags');
  }

  draw(data, again) {
    const app = this.app;
    const remote = remoteName(data.remotes);
    const remove = async (tag) => {
      const choice = await dialog({
        title: `Delete tag “${tag.name}”?`,
        description: remote ? `Delete it only here, or here and on ${remote}.` : 'The tag is removed from this repository.',
        actions: [{ label: 'Cancel', value: () => null }, remote ? { label: `Here and on ${remote}`, kind: 'danger', value: () => 'both' } : null, { label: 'Delete here', primary: true, kind: 'danger filled', value: () => 'local' }].filter(Boolean),
      });
      if (!choice) return;
      if (choice === 'both') await app.act(() => app.call('deleteRemoteTag', { name: tag.name, remote }), 'Deleted on the remote.');
      await app.act(() => app.call('deleteTag', { name: tag.name }), 'Deleted.');
      await again();
    };
    return [
      pageBar(h('span', {}, 'Names for commits that stay, usually releases such as v1.0.0.'), button('Push all tags', { iconName: 'push', disabled: !remote || !data.tags.length, busy: true, onClick: () => app.act(() => app.call('pushTag', { remote }), 'Pushed.') }), button('New tag', { kind: 'primary', iconName: 'plus', onClick: async () => (await app.git.createTag(), again()) })),
      data.tags.length
        ? table(
            [
              { label: 'Tag', class: 'lead', sort: (tag) => tag.name, cell: (tag) => h('span', { class: 'list-main' }, h('span', { class: 'list-title branch-name' }, icon('tag'), tag.name), tag.message || tag.subject ? h('span', { class: 'ws-sub ellipsis' }, tag.message || tag.subject) : null) },
              { label: 'Kind', cell: (tag) => (tag.annotated ? 'Annotated' : h('span', { class: 'ws-sub', title: 'A plain name without a message' }, 'Lightweight')) },
              { label: 'Commit', cell: (tag) => h('code', { class: 'sha' }, tag.sha) },
              { label: 'Date', sort: (tag) => tag.date ?? 0, cell: (tag) => (tag.date ? h('span', { title: fullDate(tag.date) }, timeAgo(tag.date)) : '—') },
              { label: '', class: 'actions', cell: (tag) => h('div', { class: 'row-actions' }, remote ? iconButton('push', `Push ${tag.name} to ${remote}`, () => app.act(() => app.call('pushTag', { name: tag.name, remote }), 'Pushed.')) : null, iconButton('trash', `Delete ${tag.name}`, () => remove(tag), { kind: 'ghost danger' })) },
            ],
            data.tags,
            { id: 'tags', context: (tag) => [remote ? { label: `Push to ${remote}`, icon: 'push', run: () => app.act(() => app.call('pushTag', { name: tag.name, remote }), 'Pushed.') } : null, { label: 'Copy name', icon: 'copy', run: () => app.call('clipboard.writeText', { text: tag.name }) }, '-', { label: 'Delete…', icon: 'trash', danger: true, run: () => remove(tag) }] },
          )
        : empty('tag', 'No tags yet', 'Tags name a commit for good, usually a release such as v1.0.0.', button('New tag', { kind: 'primary', onClick: async () => (await app.git.createTag(), again()) })),
    ];
  }
}

export class RemotesView extends GitPage {
  name = 'remotes-page';

  title() {
    return 'Remotes';
  }

  load() {
    return this.app.call('remotes');
  }

  draw(remotes, again) {
    const app = this.app;
    const remove = async (remote) => {
      const ok = await confirm({ title: `Remove remote “${remote.name}”?`, description: 'Only the connection is removed from this repository, together with its remote branches here. Nothing on the server changes.', confirmLabel: 'Remove', danger: true });
      if (ok && (await app.act(() => app.call('removeRemote', { name: remote.name }), 'Removed.'))) await again();
    };
    const edit = async (remote) => (await app.git.remoteForm(remote ? { name: remote.name, url: remote.fetchUrl ?? '' } : null)) && again();
    return [
      pageBar(h('span', {}, 'The servers this repository pushes to and pulls from.'), button('Fetch', { iconName: 'fetch', disabled: !remotes.length, busy: true, onClick: () => app.fetchNow() }), button('Add remote', { kind: 'primary', iconName: 'plus', onClick: () => edit(null) })),
      remotes.length
        ? table(
            [
              { label: 'Name', class: 'lead', sort: (remote) => remote.name, cell: (remote) => h('span', { class: 'list-title' }, icon('remote'), remote.name) },
              { label: 'Address', cell: (remote) => h('span', { class: 'list-main' }, h('code', { class: 'selectable' }, remote.fetchUrl ?? '—'), remote.pushUrl ? h('code', { class: 'ws-sub selectable' }, `push: ${remote.pushUrl}`) : null) },
              { label: 'Upstream', cell: (remote) => (app.state?.repository.upstream?.startsWith(`${remote.name}/`) ? h('span', { class: 'tag accent' }, app.state.repository.upstream) : '—') },
              { label: '', class: 'actions', cell: (remote) => h('div', { class: 'row-actions' }, iconButton('edit', `Edit ${remote.name}`, () => edit(remote)), iconButton('trash', `Remove ${remote.name}`, () => remove(remote), { kind: 'ghost danger' })) },
            ],
            remotes,
            { id: 'remotes', context: (remote) => [{ label: 'Edit…', icon: 'edit', run: () => edit(remote) }, { label: 'Copy address', icon: 'copy', disabled: !remote.fetchUrl, run: () => app.call('clipboard.writeText', { text: remote.fetchUrl }) }, '-', { label: 'Remove…', icon: 'trash', danger: true, run: () => remove(remote) }] },
          )
        : empty('remote', 'No remotes', 'Add the address of the server copy, for example on GitHub, to push and pull.', button('Add remote', { kind: 'primary', onClick: () => edit(null) })),
    ];
  }
}

export class NoRepositoryView {
  #app;

  constructor(app) {
    this.#app = app;
  }

  title() {
    return { history: 'History', branches: 'Branches', changes: 'Changes' }[this.#app.view] ?? 'Repository';
  }

  trail() {
    return [{ label: 'Git', run: () => this.#app.show('home') }];
  }

  render(root) {
    const app = this.#app;
    const recent = (app.summary?.recent ?? []).slice(0, 5);
    replace(
      root,
      h(
        'div',
        { class: 'page' },
        empty(
          'repo',
          'No repository is open',
          `${this.title()} shows the repository you open. Choose one of your recent repositories or open another folder.`,
          button('Open repository…', { kind: 'primary', iconName: 'folder', onClick: () => app.command('open') }),
          button('All repositories', { onClick: () => app.show('home') }),
        ),
        recent.length ? h('div', { class: 'recent-list' }, h('h3', { class: 'section-title' }, 'Recent'), recent.map((dir) => h('button', { type: 'button', class: 'ws-row link', onClick: () => app.openRepository(dir) }, icon('repo'), h('span', { class: 'list-main' }, h('span', { class: 'list-title' }, dir.split(/[\\/]/).at(-1)), h('span', { class: 'ws-sub ellipsis' }, dir)), icon('chevronRight')))) : null,
      ),
    );
  }
}
