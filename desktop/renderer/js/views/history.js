import { renderDiff } from '../diff.js';
import { button, fileLabel, h, icon, replace } from '../dom.js';
import { colorFor, fullDate, initials, plural, statusLetter, timeAgo } from '../format.js';

const PAGE = 100;

function refTags(refs) {
  return refs
    .filter((ref) => ref.name)
    .map((ref) => {
      const kind = ref.kind === 'head' ? 'green' : ref.kind === 'tag' ? 'amber' : ref.kind === 'remote' ? 'blue' : 'violet';
      return h('span', { class: `tag ${kind}` }, ref.kind === 'tag' ? `🏷 ${ref.name}` : ref.name);
    });
}

function avatar(name, email) {
  return h('span', { class: 'avatar', style: `background:${colorFor(email || name)}`, title: `${name} <${email}>` }, initials(name));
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

  constructor(app) {
    this.#app = app;
  }

  title() {
    return 'History';
  }

  async render(root) {
    this.#list = h('div', { class: 'pane-body' });
    this.#detail = h('div', { class: 'pane-body' });
    replace(
      root,
      h(
        'div',
        { class: 'split-view' },
        h('div', { class: 'pane' }, h('div', { class: 'pane-head' }, h('span', { class: 'pane-title' }, 'Commits on ', this.#app.state.repository.branch ?? 'HEAD')), this.#list),
        h('div', { class: 'pane diff-pane' }, this.#detail),
      ),
    );
    if (this.#head !== this.#app.state.repository.head) {
      this.#head = this.#app.state.repository.head;
      this.#commits = [];
      await this.#loadMore();
    }
    this.#renderList();
    this.#renderDetail();
  }

  async #loadMore() {
    try {
      const page = await this.#app.call('log', { skip: this.#commits.length, limit: PAGE });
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
      this.#commits.map((commit) =>
        h(
          'div',
          { class: `list-row${commit.sha === this.#selected?.sha ? ' active' : ''}`, onClick: () => this.#select(commit.sha) },
          avatar(commit.author, commit.email),
          h(
            'div',
            { class: 'list-main' },
            h('div', { class: 'list-title', title: commit.subject }, commit.subject),
            h(
              'div',
              { class: 'list-meta' },
              h('span', { class: 'sha' }, commit.short),
              h('span', {}, commit.author),
              h('span', { title: fullDate(commit.date) }, timeAgo(commit.date)),
              commit.parents.length > 1 ? h('span', { class: 'tag' }, 'merge') : null,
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
        h('h2', {}, subject),
        rest.join('\n').trim() ? h('pre', { class: 'body' }, rest.join('\n').trim()) : null,
        h(
          'dl',
          { class: 'meta-grid' },
          h('dt', {}, 'Author'), h('dd', {}, `${commit.author} <${commit.email}>`),
          h('dt', {}, 'Date'), h('dd', {}, fullDate(commit.date)),
          h('dt', {}, 'Commit'), h('dd', { class: 'mono' }, commit.sha),
          commit.parents.length ? [h('dt', {}, commit.parents.length > 1 ? 'Parents' : 'Parent'), h('dd', { class: 'mono' }, commit.parents.map((parent) => parent.slice(0, 10)).join('  '))] : null,
          commit.refs.length ? [h('dt', {}, 'Refs'), h('dd', {}, h('span', { class: 'refs' }, refTags(commit.refs)))] : null,
        ),
        files,
        diffBox,
      ),
    );
    if (commit.files.length === 0) return;
    const token = ++this.#token;
    try {
      const diff = await this.#app.call('commitDiff', { sha: commit.sha, path: this.#file });
      if (token === this.#token) replace(diffBox, h('div', { class: 'card' }, renderDiff(diff)));
    } catch (error) {
      if (token === this.#token) replace(diffBox, h('div', { class: 'diff-note' }, error.message));
    }
  }
}
