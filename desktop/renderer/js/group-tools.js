import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, showError, toast } from './ui.js';

const OPERATIONS = {
  status: { label: 'Status', verb: 'Checking', icon: 'refresh' },
  fetch: { label: 'Fetch', verb: 'Fetching', icon: 'fetch' },
  pull: { label: 'Pull', verb: 'Pulling', icon: 'pull', confirm: 'Each repository on a branch with an upstream is fast-forwarded to it. Repositories with a merge or rebase in progress, a detached HEAD or no upstream are skipped, and a branch that has diverged is left alone.' },
  push: { label: 'Push', verb: 'Pushing', icon: 'push', confirm: 'Each repository pushes its current branch to its upstream. Repositories with nothing to push, no upstream, or new commits on the upstream are skipped. Nothing is ever force-pushed.' },
  health: { label: 'Health check', verb: 'Checking', icon: 'check' },
  compare: { label: 'Compare branch…', verb: 'Comparing', icon: 'branch' },
};
const STATUS = { waiting: ['Waiting', ''], running: ['Running…', 'accent'], ok: ['Done', 'green'], skipped: ['Skipped', 'amber'], failed: ['Failed', 'red'], stopped: ['Not run', ''] };

export class GroupTools {
  #app;

  constructor(app) {
    this.#app = app;
  }

  menu(name) {
    return Object.entries(OPERATIONS).map(([key, operation]) => ({ key, ...operation, run: () => this.run(name, key) }));
  }

  async #plan(name) {
    try {
      return await call('groups.plan', { name });
    } catch (error) {
      showError(error);
      return null;
    }
  }

  async #compareOptions() {
    const branch = h('input', { type: 'text', placeholder: 'feature/login', spellcheck: 'false', 'aria-label': 'Branch' });
    const base = h('input', { type: 'text', value: 'main', spellcheck: 'false', 'aria-label': 'Compared with' });
    return dialog({
      title: 'Compare a branch across the group',
      description: 'For each repository: whether the branch exists (locally, or on origin), and how many commits it is ahead of and behind the base branch.',
      body: [h('label', { class: 'field' }, 'Branch', branch), h('label', { class: 'field' }, 'Compared with', base)],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Compare', primary: true, disabled: () => !branch.value.trim() || !base.value.trim(), value: () => ({ branch: branch.value.trim(), base: base.value.trim() }) },
      ],
    });
  }

  async run(name, operation) {
    const plan = await this.#plan(name);
    if (!plan) return;
    if (!plan.order.length) return toast('info', 'This group has no repositories yet.');
    const spec = OPERATIONS[operation];
    let options = {};
    if (operation === 'compare') {
      options = await this.#compareOptions();
      if (!options) return;
    }
    if (spec.confirm) {
      const ok = await confirm({
        title: `${spec.label} ${plural(plan.order.length, 'repository', 'repositories')} in “${name}”?`,
        description: `${spec.confirm} Repositories run one at a time, dependencies first. Each one succeeds or fails on its own: a failure does not stop the others, and finished repositories are not rolled back.`,
        confirmLabel: spec.label,
      });
      if (!ok) return;
    }
    const rows = new Map();
    const state = new Map(plan.order.map((entry) => [entry.path, { status: 'waiting', message: '' }]));
    let stopped = false;
    let running = true;
    const list = h('div', { class: 'tool-list' });
    const summary = h('div', { class: 'field-note' }, `${spec.verb} ${plural(plan.order.length, 'repository', 'repositories')}, one at a time…`);
    const nudge = () => list.dispatchEvent(new Event('input', { bubbles: true }));
    const paint = (entry) => {
      const current = state.get(entry.path);
      const [label, tone] = STATUS[current.status];
      const row = h(
        'div',
        { class: 'tool-row' },
        h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, entry.name), h('span', { class: 'list-meta' }, h('span', { class: `tag ${tone}` }, label), current.message ? h('span', {}, current.message) : null, entry.dependsOn.length ? h('span', { class: 'muted' }, `after ${entry.dependsOn.map((dir) => dir.split(/[\\/]/).pop()).join(', ')}`) : null)),
        current.status === 'ok' || current.status === 'failed' || current.status === 'skipped' ? button('Open', { small: true, kind: 'ghost', onClick: () => this.#app.openRepository(entry.path) }) : null,
      );
      if (rows.has(entry.path)) rows.get(entry.path).replaceWith(row);
      rows.set(entry.path, row);
      return row;
    };
    replace(list, plan.order.map(paint));
    const finished = dialog({
      title: `${spec.label.replace('…', '')}: ${name}`,
      description: 'Not atomic: each repository is changed on its own, and a failure does not undo the others.',
      size: 'xl',
      body: [summary, list],
      actions: [
        { label: 'Stop after this one', disabled: () => !running || stopped, value: () => ((stopped = true), nudge(), undefined) },
        { label: 'Close', primary: true, value: () => true },
      ],
      initialFocus: null,
    }).then(() => (stopped = true));
    const counts = { ok: 0, skipped: 0, failed: 0 };
    for (const entry of plan.order) {
      if (stopped) {
        state.set(entry.path, { status: 'stopped', message: '' });
        paint(entry);
        continue;
      }
      state.set(entry.path, { status: 'running', message: '' });
      paint(entry);
      let result;
      try {
        result = await call('groups.run', { name, path: entry.path, operation, ...options });
      } catch (error) {
        result = { status: 'failed', message: error.message };
      }
      counts[result.status] += 1;
      state.set(entry.path, { status: result.status, message: result.message });
      paint(entry);
    }
    running = false;
    const text = [counts.ok ? `${counts.ok} done` : null, counts.skipped ? `${counts.skipped} skipped` : null, counts.failed ? `${counts.failed} failed` : null, stopped && counts.ok + counts.skipped + counts.failed < plan.order.length ? `${plan.order.length - counts.ok - counts.skipped - counts.failed} not run` : null].filter(Boolean).join(', ');
    summary.textContent = `Finished: ${text || 'nothing ran'}.`;
    summary.className = `banner ${counts.failed ? 'error' : 'ok'}`;
    nudge();
    toast(counts.failed ? 'error' : 'success', `${spec.label.replace('…', '')} in “${name}”: ${text}.`);
    await this.#app.refresh();
    await finished;
  }

  async dependencies(name) {
    let group;
    try {
      group = (await call('groups.list')).groups.find((entry) => entry.name === name);
    } catch (error) {
      return showError(error);
    }
    if (!group) return;
    const label = (dir) => dir.split(/[\\/]/).pop();
    const body = h('div', { class: 'tool-stack' });
    const draw = async () => {
      const plan = await this.#plan(name);
      replace(
        body,
        plan ? h('div', { class: 'field-note' }, icon('info'), `Order for group operations: ${plan.order.map((entry) => entry.name).join(' → ')}`) : null,
        h(
          'div',
          { class: 'tool-list' },
          group.repositories.map((dir) => {
            const deps = group.dependencies.filter((entry) => entry.repository === dir).map((entry) => entry.dependsOn);
            return h(
              'div',
              { class: 'tool-row' },
              h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, label(dir)), h('span', { class: 'list-meta' }, deps.length ? ['Depends on', ...deps.map((target) => h('span', { class: 'tag accent' }, label(target)))] : h('span', { class: 'muted' }, 'No dependencies'))),
              button('Edit…', { small: true, kind: 'ghost', iconName: 'edit', onClick: () => this.#editDependencies(group, dir).then(async (updated) => updated && ((group = updated), draw())) }),
            );
          }),
        ),
      );
    };
    await draw();
    await dialog({
      title: `Dependencies in “${name}”`,
      description: 'Say which repositories each one builds on. Group operations then handle dependencies first. Nothing is detected automatically, and loops are refused.',
      size: 'xl',
      body,
      actions: [{ label: 'Close', primary: true, value: () => true }],
      initialFocus: null,
    });
  }

  async #editDependencies(group, dir) {
    const label = (entry) => entry.split(/[\\/]/).pop();
    const current = new Set(group.dependencies.filter((entry) => entry.repository === dir).map((entry) => entry.dependsOn));
    const boxes = group.repositories.filter((entry) => entry !== dir).map((entry) => ({ entry, box: h('input', { type: 'checkbox', checked: current.has(entry) }) }));
    const chosen = await dialog({
      title: `${label(dir)} depends on…`,
      description: 'Tick the repositories that must be handled before this one.',
      body: boxes.length ? boxes.map(({ entry, box }) => h('label', { class: 'check-row' }, box, h('span', {}, label(entry)), h('span', { class: 'muted mono' }, entry))) : h('div', { class: 'field-note' }, 'There are no other repositories in this group.'),
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save', primary: true, value: () => boxes.filter(({ box }) => box.checked).map(({ entry }) => entry) },
      ],
    });
    if (!chosen) return null;
    try {
      const updated = await call('groups.dependencies', { name: group.name, path: dir, dependsOn: chosen });
      toast('success', 'Dependencies saved.');
      return updated;
    } catch (error) {
      showError(error);
      return null;
    }
  }

  async commits(name) {
    const author = h('input', { type: 'text', placeholder: 'Name or email', spellcheck: 'false', 'aria-label': 'Author' });
    const branch = h('input', { type: 'text', placeholder: 'Current branch', spellcheck: 'false', 'aria-label': 'Branch' });
    const since = h('input', { type: 'date', 'aria-label': 'From' });
    const until = h('input', { type: 'date', 'aria-label': 'To' });
    const list = h('div', { class: 'tool-list' });
    const note = h('div', { class: 'field-note' });
    let token = 0;
    const load = async () => {
      const mine = ++token;
      replace(list, h('div', { class: 'field-note' }, 'Reading commits…'));
      let result;
      try {
        result = await call('groups.commits', { name, author: author.value.trim() || null, branch: branch.value.trim() || null, since: since.value || null, until: until.value || null });
      } catch (error) {
        if (mine === token) replace(list, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      if (mine !== token) return;
      note.textContent = [`${plural(result.commits.length, 'commit')}${result.total > result.commits.length ? ` of ${result.total}` : ''}, newest first.`, result.skipped.length ? `Skipped: ${result.skipped.map((entry) => `${entry.name} (${entry.message})`).join('; ')}` : null].filter(Boolean).join(' ');
      replace(
        list,
        result.commits.length
          ? result.commits.map((commit) =>
              h(
                'button',
                { type: 'button', class: 'tool-row commit-row', title: 'Open this commit in its repository', onClick: async () => {
                  await this.#app.openRepository(commit.repository);
                  this.#app.openCommit?.(commit.sha);
                } },
                h('span', { class: 'tag' }, commit.repositoryName),
                h('span', { class: 'sha' }, commit.short),
                h('span', { class: 'grow commit-subject' }, commit.subject),
                h('span', { class: 'muted' }, commit.author),
                h('span', { class: 'muted' }, new Date(commit.date).toLocaleDateString()),
              ),
            )
          : h('div', { class: 'field-note' }, 'No commits match.'),
      );
    };
    let timer = null;
    const later = () => (clearTimeout(timer), (timer = setTimeout(load, 300)));
    for (const input of [author, branch]) input.addEventListener('input', later);
    for (const input of [since, until]) input.addEventListener('change', load);
    load();
    await dialog({
      title: `Commits in “${name}”`,
      description: 'Recent commits from every repository in the group. Click one to open it in its repository.',
      size: 'xl',
      body: [h('div', { class: 'commit-filters' }, h('label', { class: 'field' }, 'Author', author), h('label', { class: 'field' }, 'Branch', branch), h('label', { class: 'field' }, 'From', since), h('label', { class: 'field' }, 'To', until)), note, list],
      actions: [{ label: 'Close', primary: true, value: () => true }],
      initialFocus: author,
    });
  }
}
