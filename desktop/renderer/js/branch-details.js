import { stackSummary } from './stacks.js';
import { button, h, icon, replace } from './dom.js';
import { colorFor, fullDate, initials, plural, timeAgo } from './format.js';
import { closePopover, dialog } from './ui.js';

function avatar(name, email) {
  return h('span', { class: 'avatar', style: `background:${colorFor(email || name)}`, title: email ? `${name} <${email}>` : name }, initials(name));
}

function when(seconds) {
  return h('span', { title: fullDate(seconds) }, timeAgo(seconds));
}

function commitLine(commit) {
  return h('div', { class: 'detail-commit' }, h('span', { class: 'sha' }, commit.short), h('span', { class: 'detail-commit-subject', title: commit.subject }, commit.subject));
}

export class BranchDetails {
  #app;
  #body = h('div', { class: 'branch-details' });
  #stack = [];
  #closed = false;

  constructor(app) {
    this.#app = app;
  }

  async open(name) {
    closePopover();
    const shown = dialog({ title: 'Branch', body: this.#body, wide: true, size: 'xl', initialFocus: null, actions: [{ label: 'Close', primary: true, value: () => true }] });
    this.#go(name);
    await shown;
    this.#closed = true;
  }

  async #go(name, { back = false } = {}) {
    if (!back && this.#stack.at(-1) !== name) this.#stack.push(name);
    replace(this.#body, h('div', { class: 'empty-state small' }, icon('refresh', 'spin'), h('strong', {}, `Reading ${name}…`)));
    try {
      const details = await this.#app.call('branchDetails', { name });
      if (this.#closed || this.#stack.at(-1) !== name) return;
      this.#draw(details);
    } catch (error) {
      if (this.#closed) return;
      replace(this.#body, h('div', { class: 'empty-state small' }, icon('alert'), h('strong', {}, 'Could not read the branch'), error.message));
    }
  }

  #back() {
    this.#stack.pop();
    const previous = this.#stack.at(-1);
    if (previous) this.#go(previous, { back: true });
  }

  #link(name) {
    return h('button', { type: 'button', class: 'branch-link', title: `Show ${name}`, onClick: () => this.#go(name) }, icon('branch'), name);
  }

  #tools(details, local) {
    const app = this.#app;
    const current = app.state?.repository.branch;
    const other = Boolean(current) && !(local && details.current);
    const then = (task) => async () => {
      await task();
      await this.#go(details.name);
    };
    const stackLabel = app.stackActions.memberOf(details.name) ? 'Stack parent…' : 'Stack on…';
    const stacked = local && (app.stackActions.memberOf(details.name) || app.stackActions.childrenOf(details.name).length > 0);
    const deleteRemote = async () => {
      await app.git.deleteRemoteBranch(details.name);
      if (!app.branches.remote.some((branch) => branch.name === details.name)) replace(this.#body, h('div', { class: 'empty-state small' }, icon('check'), h('strong', {}, `Deleted ${details.name} on the remote`)));
    };
    return h(
      'div',
      { class: 'detail-tools' },
      other ? button(`Merge into ${current}…`, { small: true, iconName: 'pull', onClick: then(() => app.git.merge(details.name)) }) : null,
      other ? button(`Rebase ${current} onto it…`, { small: true, iconName: 'branch', onClick: then(() => app.git.rebase(details.name)) }) : null,
      local ? button(stackLabel, { small: true, iconName: 'branch', onClick: then(() => app.stackActions.setParent(details.name)) }) : null,
      stacked ? button('Restack…', { small: true, iconName: 'refresh', onClick: then(() => app.stackActions.restack(details.name)) }) : null,
      button('Tag…', { small: true, iconName: 'tag', onClick: () => app.git.createTag(details.name, details.name) }),
      local ? null : button('Delete on remote…', { small: true, kind: 'ghost danger', iconName: 'trash', onClick: deleteRemote }),
    );
  }

  #headerTags(details, local) {
    if (!local) return [h('span', { class: 'tag blue' }, `remote ${details.remote}`)];
    return [
      details.current ? h('span', { class: 'tag green' }, 'current') : null,
      details.isDefault ? h('span', { class: 'tag violet' }, 'default branch') : null,
      this.#upstreamTag(details),
      details.merged ? h('span', { class: 'tag green' }, `merged into ${details.parent}`) : null,
      stackSummary(this.#app, details.name),
    ];
  }

  #markIcon(details, local) {
    if (!local) return 'fetch';
    return details.isDefault ? 'home' : 'branch';
  }

  #draw(details) {
    const app = this.#app;
    const local = details.kind === 'local';
    const switchable = local ? !details.current : !app.branches.local.some((branch) => branch.name === details.name.slice(details.remote.length + 1));
    const header = h(
      'div',
      { class: 'detail-header' },
      this.#stack.length > 1 ? button('', { kind: 'ghost', iconName: 'arrowLeft', title: 'Back', onClick: () => this.#back() }) : null,
      h('span', { class: `detail-mark${local ? '' : ' remote'}` }, icon(this.#markIcon(details, local))),
      h(
        'div',
        { class: 'grow' },
        h('h2', { class: 'branch-name' }, details.name),
        h(
          'div',
          { class: 'detail-tags' },
          this.#headerTags(details, local),
        ),
      ),
      local
        ? button('', {
            kind: 'ghost',
            iconName: 'edit',
            title: 'Rename branch',
            onClick: async () => {
              const before = new Set(app.branches.local.map((branch) => branch.name));
              await app.renameBranch(details.name);
              const renamed = app.branches.local.find((branch) => !before.has(branch.name));
              this.#go(renamed?.name ?? details.name);
            },
          })
        : null,
      local && !details.current
        ? button('', {
            kind: 'ghost danger',
            iconName: 'trash',
            title: 'Delete branch',
            onClick: async () => {
              await app.deleteBranch(details.name);
              if (!app.branches.local.some((branch) => branch.name === details.name)) {
                const parent = details.parent && app.branches.local.some((branch) => branch.name === details.parent) ? details.parent : null;
                if (parent) this.#go(parent);
                else replace(this.#body, h('div', { class: 'empty-state small' }, icon('check'), h('strong', {}, `Deleted ${details.name}`)));
              }
            },
          })
        : null,
      button('New branch from here', {
        iconName: 'plus',
        onClick: async () => {
          const before = new Set(app.branches.local.map((branch) => branch.name));
          if (!(await app.newBranch({ from: details.name }))) return;
          const created = app.branches.local.find((branch) => !before.has(branch.name));
          if (created) this.#go(created.name);
        },
      }),
      switchable
        ? button(local ? 'Switch to branch' : 'Check out', {
            kind: 'primary',
            onClick: async () => {
              await app.act(() => app.call('switchBranch', { name: details.name }), local ? 'Switched.' : 'Checked out.');
              this.#go(details.name);
            },
          })
        : null,
    );
    const tools = this.#tools(details, local);
    replace(this.#body, header, tools, local ? this.#localFacts(details) : this.#remoteFacts(details), this.#people(details), this.#commits(details));
  }

  #upstreamTag(details) {
    if (!details.upstream) return h('span', { class: 'tag' }, 'local only');
    if (details.gone) return h('span', { class: 'tag amber' }, `${details.upstream} (deleted on the remote)`);
    const sync = [details.ahead ? `↑${details.ahead}` : null, details.behind ? `↓${details.behind}` : null].filter(Boolean).join(' ');
    return h('span', { class: 'tag blue' }, `tracks ${details.upstream}${sync ? ` ${sync}` : ''}`);
  }

  #fact(label, ...value) {
    return [h('dt', {}, label), h('dd', {}, ...value)];
  }

  #relation(details) {
    if (!details.parent) return null;
    if (details.merged) return `All ${plural(details.aheadOfParent || details.totalCommits, 'commit')} were merged into ${details.parent}.`;
    if (details.aheadOfParent === 0) return `No commits of its own yet${details.behindParent ? `; ${details.parent} has ${plural(details.behindParent, 'newer commit')}` : ''}.`;
    return `${plural(details.aheadOfParent, 'commit')} not on ${details.parent}${details.behindParent ? ` · ${details.parent} has ${plural(details.behindParent, 'commit')} this branch does not` : ' · up to date with it'}.`;
  }

  #changes(details) {
    if (!details.stat || !(details.stat.files || details.aheadOfParent)) return null;
    return this.#fact('Changes since fork', `${plural(details.stat.files, 'file')} · `, h('span', { class: 'plus' }, `+${details.stat.insertions}`), ' ', h('span', { class: 'minus' }, `−${details.stat.deletions}`));
  }

  #localFacts(details) {
    const created = details.created;
    const origin = details.parent
      ? [
          this.#link(details.parent),
          h(
            'span',
            { class: `source-badge ${details.parentSource}`, title: details.parentSource === 'reflog' ? 'Git recorded this when the branch was created (local reflog).' : 'Git did not record it (or the record expired), so it was worked out from the commit history.' },
            details.parentSource === 'reflog' ? 'recorded by Git' : 'inferred from history',
          ),
        ]
      : [h('span', { class: 'muted' }, details.isDefault ? 'This is the default branch, the root of the tree.' : 'No branch it could have come from (it has its own history).')];
    const creation = created?.time
      ? [
          when(created.time),
          created.by ? [' by ', h('strong', {}, created.by)] : null,
          h('span', { class: 'muted' }, created.how?.startsWith('Created by cloning') ? ' · when the repository was cloned' : ' · on this computer'),
        ]
      : [h('span', { class: 'muted' }, 'Not recorded. Git keeps branch creation only in the local reflog (90 days by default).')];
    const relation = this.#relation(details);
    return h(
      'div',
      { class: 'detail-grid' },
      h(
        'dl',
        { class: 'meta-grid detail-facts' },
        this.#fact('Created from', ...origin),
        this.#fact('Created', ...creation),
        details.fork ? this.#fact('Fork point', h('span', { class: 'sha' }, details.fork.short), ' ', details.fork.subject, h('span', { class: 'muted' }, ' · ', when(details.fork.date))) : null,
        relation ? this.#fact('Compared with parent', relation) : null,
        this.#changes(details),
        details.firstCommit ? this.#fact('First commit', details.firstCommit.subject, h('span', { class: 'muted' }, ' · ', details.firstCommit.author, ' · ', when(details.firstCommit.date))) : null,
        details.tip ? this.#fact('Last commit', h('span', { class: 'sha' }, details.tip.short), ' ', details.tip.subject, h('span', { class: 'muted' }, ' · ', details.tip.author, ' · ', when(details.tip.date))) : null,
        details.children.length ? this.#fact('Branches created from it', h('span', { class: 'branch-links' }, details.children.map((child) => this.#link(child)))) : null,
      ),
    );
  }

  #remoteFacts(details) {
    return h(
      'div',
      { class: 'detail-grid' },
      h(
        'dl',
        { class: 'meta-grid detail-facts' },
        this.#fact(
          'Created from',
          ...(details.parent
            ? [
                this.#link(details.parent),
                details.parentSource === 'local'
                  ? h('span', { class: 'source-badge reflog', title: `The local branch ${details.short} was created from ${details.parent.slice(details.remote.length + 1)}, and both exist on ${details.remote}.` }, 'same as the local branch')
                  : h('span', { class: 'source-badge history', title: 'Git does not record where a remote branch was created from, so it was worked out from the commit history.' }, 'inferred from history'),
              ]
            : [h('span', { class: 'muted' }, details.isDefault ? `The default branch of ${details.remote}, the root of its tree.` : 'No remote branch it could have come from (it has its own history).')]),
        ),
        this.#fact('Remote', details.remote),
        this.#fact('Tracked by', details.trackedBy.length ? h('span', { class: 'branch-links' }, details.trackedBy.map((name) => this.#link(name))) : h('span', { class: 'muted' }, 'No local branch')),
        details.fork ? this.#fact('Fork point', h('span', { class: 'sha' }, details.fork.short), ' ', details.fork.subject, h('span', { class: 'muted' }, ' · ', when(details.fork.date))) : null,
        details.parent ? this.#fact('Compared with parent', this.#relation(details)) : details.comparedTo ? this.#fact(`Not on ${details.comparedTo}`, plural(details.totalCommits, 'commit')) : null,
        this.#changes(details),
        details.firstCommit ? this.#fact('First commit', details.firstCommit.subject, h('span', { class: 'muted' }, ' · ', details.firstCommit.author, ' · ', when(details.firstCommit.date))) : null,
        details.tip ? this.#fact('Last commit', h('span', { class: 'sha' }, details.tip.short), ' ', details.tip.subject, h('span', { class: 'muted' }, ' · ', details.tip.author, ' · ', when(details.tip.date))) : null,
        details.children?.length ? this.#fact('Branches created from it', h('span', { class: 'branch-links' }, details.children.map((child) => this.#link(child)))) : null,
        this.#fact('Created', h('span', { class: 'muted' }, 'Git does not record who created a remote branch.')),
      ),
    );
  }

  #people(details) {
    if (!details.authors.length) return null;
    const top = details.authors[0].commits;
    return h(
      'section',
      { class: 'detail-section' },
      h('h3', {}, icon('user'), details.kind === 'local' && details.parent ? `Who worked on it (commits not on ${details.parent})` : 'Who worked on it', details.authorsComplete ? null : h('span', { class: 'muted' }, ' · latest 1000 commits')),
      h(
        'div',
        { class: 'detail-authors' },
        details.authors.slice(0, 8).map((author) =>
          h(
            'div',
            { class: 'detail-author' },
            avatar(author.name, author.email),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, author.name), h('div', { class: 'list-meta' }, plural(author.commits, 'commit'), ' · last ', when(author.last))),
            h('div', { class: 'author-bar' }, h('span', { style: `width:${Math.max(6, Math.round((author.commits / top) * 100))}%` })),
          ),
        ),
        details.authors.length > 8 ? h('div', { class: 'muted' }, `and ${plural(details.authors.length - 8, 'other author')}`) : null,
      ),
    );
  }

  #commits(details) {
    const title = details.kind === 'local' ? (details.parent ? `Commits made on this branch` : 'Recent commits') : details.comparedTo ? `Commits not on ${details.comparedTo}` : 'Recent commits';
    return h(
      'section',
      { class: 'detail-section' },
      h('h3', {}, icon('history'), title, h('span', { class: 'muted' }, ` · ${details.totalCommits}`)),
      details.commits.length
        ? h(
            'div',
            { class: 'card detail-commits' },
            details.commits.map((commit) =>
              h('div', { class: 'list-row' }, avatar(commit.author, commit.email), h('div', { class: 'list-main' }, commitLine(commit), h('div', { class: 'list-meta' }, commit.author, ' · ', when(commit.date)))),
            ),
            details.totalCommits > details.commits.length ? h('div', { class: 'diff-note' }, `and ${plural(details.totalCommits - details.commits.length, 'earlier commit')}`) : null,
          )
        : h('div', { class: 'diff-note' }, details.kind === 'local' && details.parent ? `No commits that ${details.parent} does not already have.` : 'No commits.'),
    );
  }
}
