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
    this.#run();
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
        if (key !== this.#key) this.#run();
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
    button.title = `Conflict forecast: merging ${conflicting.length === 1 ? first.target : `${conflicting.length} branches (${conflicting.map((entry) => entry.target).join(', ')})`} would conflict in ${plural(files.size, 'file')}. Click for details.`;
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

  #row(entry, close) {
    const status = entry.available === false
      ? h('span', { class: 'tag' }, 'needs Git 2.38')
      : entry.clean === false
        ? h('span', { class: 'tag red' }, plural(entry.files.length, 'conflicting file'))
        : entry.clean === null
          ? h('span', { class: 'tag' }, 'could not check')
          : entry.upToDate
            ? h('span', { class: 'tag green' }, 'nothing new')
            : h('span', { class: 'tag green' }, `merges cleanly · ${plural(entry.behind, 'new commit')}`);
    const role = { main: 'default branch', upstream: 'your remote branch', teammate: entry.author ? `${entry.author}'s branch${entry.date ? ` · ${timeAgo(entry.date)}` : ''}` : 'another branch' }[entry.role];
    return h(
      'div',
      { class: `forecast-row${entry.clean === false ? ' conflict' : ''}` },
      h('div', { class: 'forecast-head' }, icon(entry.clean === false ? 'alert' : 'check'), h('span', { class: 'branch-name grow' }, entry.target), status),
      h('div', { class: 'forecast-role' }, role),
      entry.clean === false
        ? h(
            'div',
            { class: 'forecast-files' },
            entry.files.slice(0, 8).map((file) =>
              h(
                'div',
                { class: 'forecast-file' },
                h('span', { class: 'mono' }, file.path),
                file.changedBy ? h('span', { class: 'muted' }, ` · ${file.changedBy.author}, ${timeAgo(file.changedBy.date)}: ${file.changedBy.subject}`) : null,
              ),
            ),
            entry.files.length > 8 ? h('div', { class: 'muted' }, `and ${entry.files.length - 8} more`) : null,
          )
        : null,
      entry.clean === false
        ? h(
            'div',
            { class: 'forecast-actions' },
            button('Compare…', { small: true, kind: 'ghost', onClick: () => (close(), this.#app.comparer.open({ to: entry.target })) }),
            button('Pull it in now…', { small: true, kind: 'primary', iconName: 'pull', onClick: () => (close(), this.#app.git.pullFrom(entry.target)) }),
          )
        : null,
    );
  }
}
