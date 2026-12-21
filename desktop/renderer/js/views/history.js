import { diffView } from '../diff.js';
import { button, fileLabel, h, icon, replace } from '../dom.js';
import { colorFor, fullDate, initials, plural, statusLetter, timeAgo } from '../format.js';
import { noteCard } from '../notes-archive.js';
import { signatureBadge } from '../signing.js';
import { popover } from '../ui.js';
import { menuButton } from '../workspace/widgets.js';

const PAGE = 100;
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

function refTags(refs) {
  return refs
    .filter((ref) => ref.name)
    .map((ref) => {
      const kind = ref.kind === 'head' ? 'green' : ref.kind === 'tag' ? 'amber' : ref.kind === 'remote' ? 'blue' : 'violet';
      return h('span', { class: `tag ${kind}` }, ref.kind === 'tag' ? [icon('tag'), ref.name] : ref.name);
    });
}

function avatar(name, email, size = '') {
  return h('span', { class: `avatar${size ? ` ${size}` : ''}`, style: `background:${colorFor(email || name)}`, title: `${name} <${email}>` }, initials(name));
}

export class HistoryView {
  #app;
  #commits = [];
  #more = false;
  #head = undefined;
  #selected = null;
  #file = null;
  #list = null;
  #detail = null;
  #token = 0;
  #ref = null;
  #loadedRef = null;

  constructor(app) {
    this.#app = app;
  }

  title() {
    return 'History';
  }

  async openCommit(sha) {
    this.#ref = sha;
    this.#loadedRef = null;
    this.#selected = null;
    await this.#app.show('history');
  }

  async render(root) {
    this.#list = h('div', { class: 'pane-body' });
    this.#detail = h('div', { class: 'pane-body' });
    const { local, remote } = this.#app.branches;
    const known = new Set([...local, ...remote].map((branch) => branch.name));
    if (this.#ref && !known.has(this.#ref) && !FULL_SHA.test(this.#ref)) this.#ref = null;
    const current = this.#app.state.repository.branch;
    const picker = h(
      'select',
      { class: 'history-ref', title: 'Show the commits of another branch, for example to cherry-pick from it', onChange: (event) => this.#showRef(event.target.value || null) },
      h('option', { value: '', selected: !this.#ref }, `${current ?? 'HEAD'} (current)`),
      this.#ref && FULL_SHA.test(this.#ref) ? h('option', { value: this.#ref, selected: true }, `${this.#ref.slice(0, 7)} (from the reflog)`) : null,
      local.filter((branch) => !branch.current).length ? h('optgroup', { label: 'Local branches' }, local.filter((branch) => !branch.current).map((branch) => h('option', { value: branch.name, selected: branch.name === this.#ref }, branch.name))) : null,
      remote.length ? h('optgroup', { label: 'Remote branches' }, remote.map((branch) => h('option', { value: branch.name, selected: branch.name === this.#ref }, branch.name))) : null,
    );
    replace(
      root,
      h(
        'div',
        { class: 'split-view' },
        h('div', { class: 'pane history-list' }, h('div', { class: 'pane-head' }, h('span', { class: 'pane-title' }, icon('history'), 'Commits'), picker), this.#list),
        h('div', { class: 'pane diff-pane' }, this.#detail),
      ),
    );
    if (this.#head !== this.#app.state.repository.head || this.#loadedRef !== this.#ref) {
      this.#head = this.#app.state.repository.head;
      this.#loadedRef = this.#ref;
      this.#commits = [];
      this.#selected = null;
      await this.#loadMore();
    }
    this.#renderList();
    this.#renderDetail();
  }

  async #loadMore() {
    try {
      const page = await this.#app.call('log', { ref: this.#ref ?? 'HEAD', skip: this.#commits.length, limit: PAGE });
      this.#commits.push(...page.commits);
      this.#more = page.more;
      if (!this.#selected && this.#commits[0]) await this.#select(this.#commits[0].sha, false);
      if (this.#selected && !this.#commits.some((commit) => commit.sha === this.#selected.sha)) this.#selected = null;
    } catch (error) {
      this.#app.error(error);
    }
  }

  #renderList() {
    if (this.#commits.length === 0) {
      replace(this.#list, h('div', { class: 'empty-state' }, icon('history'), h('strong', {}, 'No commits yet'), 'Your first commit will appear here.'));
      return;
    }
    replace(
      this.#list,
      this.#commits.map((commit, index) =>
        h(
          'div',
          {
            role: 'button',
            tabindex: '0',
            'aria-current': commit.sha === this.#selected?.sha ? 'true' : null,
            onKeydown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              void this.#select(commit.sha);
            },
            class: `list-row commit-row${commit.sha === this.#selected?.sha ? ' active' : ''}${index === 0 ? ' first' : ''}${index === this.#commits.length - 1 && !this.#more ? ' last' : ''}${commit.parents.length > 1 ? ' merge' : ''}${commit.refs.some((ref) => ref.kind === 'head') ? ' head' : ''}`,
            onClick: () => this.#select(commit.sha),
            onContextmenu: (event) => {
              event.preventDefault();
              this.#menu(event.currentTarget, commit);
            },
          },
          h('span', { class: 'timeline-node' }),
          h(
            'div',
            { class: 'list-main' },
            h('div', { class: 'list-title', title: commit.subject }, commit.subject),
            h(
              'div',
              { class: 'list-meta' },
              avatar(commit.author, commit.email, 'tiny'),
              h('span', {}, commit.author),
              h('span', { class: 'sha' }, commit.short),
              h('span', { title: fullDate(commit.date) }, timeAgo(commit.date)),
              commit.parents.length > 1 ? h('span', { class: 'tag' }, 'merge') : null,
              this.#ref && commit.onCurrent ? h('span', { class: 'tag', title: `Already on ${this.#app.state.repository.branch ?? 'HEAD'}` }, 'on current') : null,
              h('span', { class: 'refs' }, refTags(commit.refs)),
            ),
          ),
        ),
      ),
      this.#more
        ? h(
            'div',
            { class: 'load-more' },
            button('Load more', {
              small: true,
              onClick: async () => {
                await this.#loadMore();
                this.#renderList();
              },
            }),
          )
        : null,
    );
  }

  async #showRef(ref) {
    this.#ref = ref;
    this.#loadedRef = null;
    await this.#app.show('history');
  }

  #target(commit) {
    return { sha: commit.sha, short: commit.short ?? commit.sha.slice(0, 7), subject: commit.subject ?? commit.message?.split('\n')[0] ?? '' };
  }

  #choices(commit) {
    const git = this.#app.git;
    const target = this.#target(commit);
    const viewingOther = Boolean(this.#ref);
    const listed = this.#commits.find((entry) => entry.sha === commit.sha);
    const alreadyHere = viewingOther && listed?.onCurrent;
    const isHead = !viewingOther && this.#commits[0]?.sha === commit.sha;
    const branch = this.#app.state.repository.branch ?? 'HEAD';
    const file = this.#selected?.sha === commit.sha ? this.#file : null;
    return [
      viewingOther && !alreadyHere ? { icon: 'plus', label: `Cherry-pick onto ${branch}`, inline: true, title: `Copy this commit onto ${branch}`, run: () => git.cherryPick(target), primary: true } : null,
      isHead ? { icon: 'arrowLeft', label: 'Undo commit', inline: true, title: 'Remove this commit and keep its changes staged', run: () => git.undoLastCommit() } : null,
      { icon: 'refresh', label: 'Revert', inline: true, title: 'Add a new commit that undoes this one', run: () => git.revert(target) },
      viewingOther || isHead ? null : { icon: 'history', label: 'Reset to here…', title: `Move ${branch} back to this commit`, run: () => git.reset(target) },
      { icon: 'history', label: file ? 'Restore this file…' : 'Restore files…', inline: true, title: 'Make files in your working tree or staging area match this commit', run: () => this.#app.restorer.open(commit, file) },
      viewingOther || isHead || !this.#app.state.repository.branch ? null : { icon: 'edit', label: 'Edit history from here…', title: 'Reorder, reword, squash or drop the commits after this one', run: () => this.#app.rewriter.open({ sha: commit.sha, short: target.short, subject: target.subject }) },
      isHead || this.#app.state.repository.bisecting ? null : { icon: 'search', label: 'Bisect from here…', title: 'Find the commit after this one that introduced a problem', run: () => this.#app.bisector.open({ good: commit.sha }) },
      file && this.#selected?.files.find((entry) => entry.path === file)?.status !== 'D' ? { icon: 'eye', label: 'Blame this file', inline: true, title: 'Show who last changed each line of this file, as of this commit', run: () => this.#app.blamer.open({ path: file, rev: commit.sha }) } : null,
      file ? { icon: 'history', label: 'File history', inline: true, title: 'List every commit that changed this file', run: () => this.#app.fileHistory.open({ path: file, ref: viewingOther ? commit.sha : 'HEAD' }) } : null,
      { icon: 'fit', label: 'Compare…', title: 'See everything that differs between this commit and another branch, tag or commit', run: () => this.#app.comparer.open({ from: commit.sha, to: this.#app.state.repository.branch ?? 'HEAD' }) },
      { icon: 'branch', label: 'New branch here…', title: 'Start a branch at this commit', run: () => this.#app.newBranch({ from: commit.sha, commit: { sha: commit.sha, short: target.short, subject: target.subject, date: commit.date ?? null } }) },
      { icon: 'fetch', label: 'Export archive…', title: 'Save the files of this commit as a ZIP or tar archive', run: () => this.#app.archiver.open({ ref: commit.sha, label: `${target.short} “${target.subject}”` }) },
      { icon: 'tag', label: 'Tag…', title: 'Give this commit a name such as a version number', run: () => git.createTag(commit.sha, `${target.short} “${target.subject}”`) },
    ].filter(Boolean);
  }

  #actions(commit) {
    return h(
      'div',
      { class: 'commit-actions' },
      this.#choices(commit).filter((choice) => choice.inline).map((choice) => button(choice.label, { small: true, kind: choice.primary ? 'primary' : '', iconName: choice.icon, title: choice.title, onClick: () => choice.run() })),
      menuButton('More for this commit', () => this.#choices(commit).filter((choice) => !choice.inline)),
    );
  }

  #menu(anchor, commit) {
    popover(anchor, (node, close) => {
      node.append(
        h(
          'div',
          { class: 'popover-list' },
          h('div', { class: 'popover-label' }, `${commit.short} ${commit.subject}`),
          this.#choices(commit).map((choice) => h('button', { type: 'button', class: 'popover-item', title: choice.title, onClick: () => (close(), choice.run()) }, icon(choice.icon), h('span', { class: 'grow' }, choice.label))),
        ),
      );
    });
  }

  async #select(sha, render = true) {
    const token = ++this.#token;
    try {
      const details = await this.#app.call('commitDetails', { sha });
      if (token !== this.#token) return;
      this.#selected = details;
      this.#file = details.files.length === 1 ? details.files[0].path : null;
    } catch (error) {
      this.#app.error(error);
    }
    if (render) {
      this.#renderList();
      this.#renderDetail();
    }
  }

  async #renderDetail() {
    const commit = this.#selected;
    if (!commit) {
      replace(this.#detail, h('div', { class: 'empty-state' }, icon('history'), h('strong', {}, 'Select a commit')));
      return;
    }
    const [subject, ...rest] = commit.message.split('\n');
    const diffBox = h('div', {});
    const files = h(
      'div',
      { class: 'card' },
      h('div', { class: 'card-head' }, h('span', {}, plural(commit.files.length, 'file'), ' changed'), this.#file ? button('Show all', { small: true, kind: 'ghost', onClick: () => ((this.#file = null), this.#renderDetail()) }) : null),
      commit.files.map((file) =>
        h(
          'div',
          { class: `file-row${file.path === this.#file ? ' active' : ''}`, onClick: () => ((this.#file = file.path), this.#renderDetail()) },
          h('span', { class: `status-chip ${statusLetter(file.status)}` }, statusLetter(file.status)),
          fileLabel(file.path),
          file.original ? h('span', { class: 'tag' }, `from ${file.original}`) : null,
        ),
      ),
    );
    replace(
      this.#detail,
      h(
        'div',
        { class: 'details' },
        h(
          'div',
          { class: 'commit-hero' },
          h('div', { class: 'commit-hero-refs' }, h('span', { class: 'tag mono' }, commit.sha.slice(0, 7)), signatureBadge(commit.sha), h('span', { class: 'refs' }, refTags(commit.refs))),
          h('h2', {}, subject),
          h(
            'div',
            { class: 'commit-byline' },
            avatar(commit.author, commit.email, 'large'),
            h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, commit.author), h('span', { class: 'list-meta' }, h('span', {}, commit.email), h('span', { title: fullDate(commit.date) }, `committed ${timeAgo(commit.date)}`))),
          ),
          this.#actions(commit),
        ),
        rest.join('\n').trim() ? h('pre', { class: 'body' }, rest.join('\n').trim()) : null,
        h(
          'dl',
          { class: 'meta-grid' },
          h('dt', {}, 'Commit'), h('dd', { class: 'mono' }, commit.sha),
          commit.parents.length ? [h('dt', {}, commit.parents.length > 1 ? 'Parents' : 'Parent'), h('dd', { class: 'mono' }, commit.parents.map((parent) => parent.slice(0, 10)).join('  '))] : null,
        ),
        noteCard(this.#app, commit),
        files,
        diffBox,
      ),
    );
    if (commit.files.length === 0) return;
    const file = this.#file;
    replace(diffBox, h('div', { class: 'card' }, diffView({ load: (options) => this.#app.call('commitDiff', { sha: commit.sha, path: file, ...options }), images: { old: commit.parents[0] ?? null, new: commit.sha } })));
  }
}
