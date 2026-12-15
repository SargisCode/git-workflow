import { call } from './api.js';
import { button, h, icon } from './dom.js';
import { plural, timeAgo } from './format.js';
import { popover } from './ui.js';

const $ = (id) => document.getElementById(id);

export class ForecastBadge {
  #app;
  #key = null;
  #data = null;
  #running = false;
  #queued = false;

  constructor(app) {
    this.#app = app;
    $('forecast-button').addEventListener('click', () => this.open());
  }

  get data() {
    return this.#data;
  }

  update() {
    const repository = this.#app.state?.repository;
    const key = repository ? `${repository.root}|${repository.branch}|${repository.head}|${repository.lastFetched ?? 0}|${this.#app.fetchStatus?.lastFetched ?? 0}` : null;
    if (!key) {
      this.#key = null;
      this.#data = null;
      return this.#render();
    }
    if (key === this.#key) return this.#render();
    if (this.#key?.split('|')[0] !== repository.root) this.#data = null;
    this.#key = key;
    this.#render();
    void this.#run();
  }

  async #run() {
    if (this.#running) {
      this.#queued = true;
      return;
    }
    this.#running = true;
    const key = this.#key;
    try {
      const data = await call('forecast');
      if (key === this.#key) this.#data = data;
    } catch {
      if (key === this.#key) this.#data = null;
    } finally {
      this.#running = false;
      this.#render();
      if (this.#queued) {
        this.#queued = false;
        if (key !== this.#key) void this.#run();
      }
    }
  }

  #conflicting() {
    return (this.#data?.results ?? []).filter((entry) => entry.clean === false);
  }

  #render() {
    const button = $('forecast-button');
    const conflicting = this.#conflicting();
    button.hidden = !conflicting.length;
    if (!conflicting.length) return;
    const first = conflicting[0];
    const files = new Set(conflicting.flatMap((entry) => entry.files.map((file) => file.path)));
    $('forecast-label').textContent = String(conflicting.length);
    const what = conflicting.length === 1 ? first.target : `${conflicting.length} branches (${conflicting.map((entry) => entry.target).join(', ')})`;
    button.title = `Conflict forecast: merging ${what} would conflict in ${plural(files.size, 'file')}. Click for details.`;
  }

  open() {
    const data = this.#data;
    if (!data) return;
    popover($('forecast-button'), (node, close) => {
      node.classList.add('forecast-popover');
      node.append(
        h('div', { class: 'popover-label' }, 'Conflict forecast'),
        h('div', { class: 'forecast-intro' }, `What would happen if ${data.branch ?? 'HEAD'} merged these branches now. Worked out from your commits, without changing anything.`),
        ...(data.results.length ? data.results.map((entry) => this.#row(entry, close)) : [h('div', { class: 'forecast-intro' }, 'No remote branch to compare with yet.')]),
      );
    });
  }

  #status(entry) {
    if (entry.available === false) return h('span', { class: 'tag' }, 'needs Git 2.38');
    if (entry.clean === false) return h('span', { class: 'tag red' }, plural(entry.files.length, 'conflicting file'));
    if (entry.clean === null) return h('span', { class: 'tag' }, 'could not check');
    if (entry.upToDate) return h('span', { class: 'tag green' }, 'nothing new');
    return h('span', { class: 'tag green' }, `merges cleanly · ${plural(entry.behind, 'new commit')}`);
  }

  #role(entry) {
    if (entry.role === 'main') return 'default branch';
    if (entry.role === 'upstream') return 'your remote branch';
    if (!entry.author) return 'another branch';
    const when = entry.date ? ` · ${timeAgo(entry.date)}` : '';
    return `${entry.author}'s branch${when}`;
  }

  #files(entry) {
    const rows = entry.files.slice(0, 8).map((file) => {
      const by = file.changedBy ? h('span', { class: 'muted' }, ` · ${file.changedBy.author}, ${timeAgo(file.changedBy.date)}: ${file.changedBy.subject}`) : null;
      return h('div', { class: 'forecast-file' }, h('span', { class: 'mono' }, file.path), by);
    });
    const more = entry.files.length > 8 ? h('div', { class: 'muted' }, `and ${entry.files.length - 8} more`) : null;
    return h('div', { class: 'forecast-files' }, rows, more);
  }

  #actions(entry, close) {
    const compare = () => {
      close();
      this.#app.comparer.open({ to: entry.target });
    };
    const pull = () => {
      close();
      this.#app.git.pullFrom(entry.target);
    };
    return h('div', { class: 'forecast-actions' }, button('Compare…', { small: true, kind: 'ghost', onClick: compare }), button('Pull it in now…', { small: true, kind: 'primary', iconName: 'pull', onClick: pull }));
  }

  #row(entry, close) {
    const conflict = entry.clean === false;
    return h(
      'div',
      { class: conflict ? 'forecast-row conflict' : 'forecast-row' },
      h('div', { class: 'forecast-head' }, icon(conflict ? 'alert' : 'check'), h('span', { class: 'branch-name grow' }, entry.target), this.#status(entry)),
      h('div', { class: 'forecast-role' }, this.#role(entry)),
      conflict ? this.#files(entry) : null,
      conflict ? this.#actions(entry, close) : null,
    );
  }
}
