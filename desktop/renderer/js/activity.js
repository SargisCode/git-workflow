import { call } from './api.js';
import { h, icon, replace } from './dom.js';
import { timeAgo } from './format.js';
import { dialog, showError } from './ui.js';

const SHOW_AFTER_MS = 400;

const STATUS = {
  running: { label: 'Running', tone: '' },
  succeeded: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'error' },
  cancelled: { label: 'Cancelled', tone: 'warn' },
  'timed-out': { label: 'Timed out', tone: 'error' },
};

function duration(ms) {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

const commandLine = (command) => (command.shell ? `${command.args.join(' ')}  (shell)` : [command.program ?? 'git', ...command.args].join(' '));

function progressOf({ phase, percent }) {
  return h(
    'span',
    { class: 'activity-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(percent), 'aria-valuetext': `${phase} ${percent}%` },
    h('span', { class: 'activity-phase' }, phase),
    h('span', { class: 'activity-bar' }, h('span', { style: `width: ${percent}%` })),
    h('span', { class: 'activity-percent' }, `${percent}%`),
  );
}

export class ActivityMonitor {
  #root;
  #running = new Map();
  #timers = new Map();

  constructor(root) {
    this.#root = root;
  }

  start() {
    window.gitWorkflow.onOperation((update) => this.#update(update));
  }

  #update({ phase, operation }) {
    if (phase === 'finish') {
      clearTimeout(this.#timers.get(operation.id));
      this.#timers.delete(operation.id);
      this.#running.delete(operation.id);
    } else if (phase === 'start') {
      this.#timers.set(operation.id, setTimeout(() => {
        this.#timers.delete(operation.id);
        if (this.#running.has(operation.id)) this.#running.get(operation.id).visible = true;
        this.#render();
      }, SHOW_AFTER_MS));
      this.#running.set(operation.id, { operation, visible: false });
    } else if (this.#running.has(operation.id)) {
      this.#running.get(operation.id).operation = operation;
    }
    this.#render();
  }

  #render() {
    const visible = [...this.#running.values()].filter((entry) => entry.visible).map((entry) => entry.operation);
    this.#root.hidden = visible.length === 0;
    replace(
      this.#root,
      visible.map((operation) =>
        h(
          'div',
          { class: 'activity-row', role: 'status' },
          icon('refresh', 'spin'),
          h('span', { class: 'activity-label', title: operation.commands.at(-1) ? commandLine(operation.commands.at(-1)) : operation.label }, `${operation.label}…`),
          operation.progress ? progressOf(operation.progress) : null,
          operation.cancellable
            ? h('button', { type: 'button', class: 'btn small ghost', title: `Stop ${operation.label}`, onClick: () => this.cancel(operation) }, 'Cancel')
            : null,
        ),
      ),
    );
  }

  async cancel(operation) {
    try {
      await call('operations.cancel', { id: operation.id });
    } catch (error) {
      showError(error);
    }
  }

  async openLog() {
    const body = h('div', { class: 'activity-log' });
    let all = false;
    const load = async () => {
      let entries;
      try {
        entries = await call('operations.history', { all, limit: 200 });
      } catch (error) {
        replace(body, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      replace(
        body,
        h(
          'label',
          { class: 'check' },
          h('input', { type: 'checkbox', checked: all, onChange: (event) => ((all = event.target.checked), load()) }),
          'Show every repository',
        ),
        entries.length
          ? entries.map((entry) => this.#entry(entry, all))
          : h('div', { class: 'empty-state small' }, icon('history'), h('strong', {}, 'Nothing has run yet'), 'Actions that change the repository are listed here with their Git commands and output.'),
      );
    };
    await load();
    await dialog({
      title: 'Activity',
      description: 'What git-workflow ran in this session, newest first. Only actions that change a repository, and anything that failed, are kept.',
      body,
      wide: true,
      initialFocus: null,
      actions: [
        { label: 'Clear', value: async () => (await call('operations.clearHistory'), await load(), undefined) },
        { label: 'Close', primary: true, value: () => true },
      ],
    });
  }

  #entry(entry, showRepository) {
    const status = STATUS[entry.status] ?? STATUS.failed;
    const output = [entry.commands.map((command) => `$ ${commandLine(command)}  → ${command.stopped ?? `exit ${command.code}`}`).join('\n'), entry.stderr.trim(), entry.stdout.trim()].filter(Boolean).join('\n\n');
    return h(
      'details',
      { class: 'activity-entry' },
      h(
        'summary',
        {},
        h('span', { class: `dot ${status.tone}` }),
        h('span', { class: 'activity-title' }, entry.label),
        showRepository && entry.repository ? h('span', { class: 'muted' }, entry.repository.split(/[\\/]/).pop()) : null,
        h('span', { class: 'tag' }, status.label),
        h('span', { class: 'muted grow-right' }, `${timeAgo(Math.round(entry.startedAt / 1000))} · ${duration(entry.durationMs)}`),
      ),
      entry.error ? h('div', { class: 'activity-error' }, entry.error.message, entry.error.hint ? h('div', { class: 'muted' }, entry.error.hint) : null, h('div', { class: 'muted' }, `Category: ${entry.error.category}${entry.exitCode !== null ? ` · exit code ${entry.exitCode}` : ''}`)) : null,
      output ? h('pre', { class: 'activity-output selectable' }, output) : h('div', { class: 'muted' }, 'No Git output.'),
      h('div', { class: 'activity-meta muted' }, `ID ${entry.id}`),
    );
  }
}
