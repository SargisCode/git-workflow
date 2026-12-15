import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { fullDate, plural, timeAgo } from './format.js';
import { confirm, dialog } from './ui.js';

const AUTOSAVE_EVERY = 5 * 60_000;
const TICK = 60_000;
const STATUS = { A: 'new', M: 'changed', D: 'deleted', T: 'changed' };

const REASON_ICONS = { autosave: 'history', manual: 'stash' };
const STATUS_TAGS = { D: 'tag red', A: 'tag green' };

export class SnapshotsDialog {
  #app;
  #enabled = new Map();
  #lastSaved = new Map();
  #saving = false;

  constructor(app) {
    this.#app = app;
    setInterval(() => this.#tick(), TICK);
  }

  enabledFor(root) {
    return this.#enabled.get(root) === true;
  }

  async #settings(root) {
    if (!this.#enabled.has(root)) {
      try {
        this.#enabled.set(root, (await call('snapshots')).enabled);
      } catch {
        return false;
      }
    }
    return this.#enabled.get(root);
  }

  async #tick() {
    const state = this.#app.state;
    if (!state || this.#app.locked || this.#saving || document.visibilityState !== 'visible' || !state.files?.length) return;
    const root = state.repository.root;
    if (!(await this.#settings(root))) return;
    if (Date.now() - (this.#lastSaved.get(root) ?? 0) < AUTOSAVE_EVERY) return;
    this.#saving = true;
    try {
      await call('snapshotCreate', { reason: 'autosave' });
      this.#lastSaved.set(root, Date.now());
    } catch {
      this.#lastSaved.set(root, Date.now());
    } finally {
      this.#saving = false;
    }
  }

  async open() {
    const root = this.#app.state?.repository.root;
    if (!root) return;
    const body = h('div', { class: 'snapshots' }, h('div', { class: 'field-note' }, 'Loading snapshots…'));
    let finish = () => {};
    let data;
    const load = async () => {
      try {
        data = await call('snapshots');
      } catch (error) {
        replace(body, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      this.#enabled.set(root, data.enabled);
      const leave = (next) => {
        finish(null);
        next();
      };
      const failure = data.lastError ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `The last snapshot could not be saved: ${data.lastError.message}`)) : null;
      replace(body, this.#settingsCard(data, load), failure, this.#list(data, load, leave));
    };
    void load();
    await dialog({
      title: 'Snapshots of uncommitted work',
      description: 'Copies of your changed and new files, saved automatically every few minutes while you work and right before anything that could throw changes away. Your files, staging area, branches and stashes are not touched.',
      body,
      size: 'xl',
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
      bind: (done) => (finish = done),
    });
  }

  #settingsCard(data, reload) {
    const days = h('select', { 'aria-label': 'Keep snapshots for', disabled: !data.enabled }, [1, 3, 7, 14, 30].map((value) => h('option', { value, selected: value === data.days }, plural(value, 'day'))));
    days.addEventListener('change', async () => {
      if (await this.#app.act(() => call('snapshotSettings', { enabled: true, days: Number(days.value) }), 'Saved.')) reload();
    });
    const toggle = async () => {
      if (!data.enabled) {
        const ok = await confirm({
          title: 'Turn on snapshots for this repository?',
          description: `Copies of your uncommitted files are stored as hidden Git objects under refs/git-workflow/snapshots in this repository. They stay on this computer: a normal push never sends them. Snapshots older than ${plural(data.days, 'day')}, and all but the newest ${data.max}, are deleted automatically. Files over 50 MB are left out. This saves “git-workflow.snapshots = true” in this repository's Git settings.`,
          confirmLabel: 'Turn on',
        });
        if (!ok) return;
      }
      if (await this.#app.act(() => call('snapshotSettings', { enabled: !data.enabled }), data.enabled ? 'Turned off.' : 'Turned on.')) reload();
    };
    return h(
      'div',
      { class: `snapshot-settings${data.enabled ? ' on' : ''}` },
      icon(data.enabled ? 'check' : 'info'),
      h('div', { class: 'grow' }, h('strong', {}, data.enabled ? 'Snapshots are on' : 'Snapshots are off'), h('div', { class: 'muted' }, data.enabled ? 'Saved every 5 minutes while files change, and before discarding, resetting, cleaning, switching branch, pulling, merging, rebasing, restoring or aborting.' : 'Turn them on to be able to bring back uncommitted work after a discard, a hard reset or a crash.')),
      h('label', { class: 'snapshot-days' }, 'Keep', days),
      data.enabled ? button('Save now', { small: true, iconName: 'stash', onClick: async () => (await this.#app.act(() => call('snapshotCreate', { reason: 'manual' }), 'Saved.')) && reload() }) : null,
      button(data.enabled ? 'Turn off' : 'Turn on…', { small: true, kind: data.enabled ? 'ghost' : 'primary', onClick: toggle }),
    );
  }

  #list(data, reload, leave) {
    if (!data.snapshots.length) return h('div', { class: 'field-note' }, icon('check'), data.enabled ? 'No snapshots yet. One is saved as soon as you have uncommitted changes.' : 'No snapshots.');
    const rows = data.snapshots.map((entry) => this.#row(entry, reload, leave));
    return h(
      'div',
      { class: 'snapshot-list' },
      h('div', { class: 'snapshot-list-head' }, h('strong', {}, plural(data.snapshots.length, 'snapshot')), h('span', { class: 'muted' }, 'Newest first. Click one to see its files.'), h('span', { class: 'spacer' }), button('Delete all…', { small: true, kind: 'ghost danger', iconName: 'trash', onClick: () => this.#removeAll(data, reload) })),
      rows,
    );
  }

  #row(entry, reload, leave) {
    const detail = h('div', { class: 'snapshot-detail', hidden: true });
    const row = h(
      'div',
      { class: 'snapshot-row' },
      h(
        'button',
        { type: 'button', class: 'snapshot-head', onClick: () => this.#toggle(entry, detail, reload, leave) },
        icon(REASON_ICONS[entry.reason] ?? 'alert'),
        h('span', { class: 'list-title grow' }, entry.label),
        entry.branch ? h('span', { class: 'branch-name muted' }, entry.branch) : null,
        entry.skipped ? h('span', { class: 'tag amber', title: 'Files over 50 MB were left out' }, `${entry.skipped} left out`) : null,
        h('span', { class: 'muted', title: fullDate(entry.date) }, timeAgo(entry.date)),
      ),
      detail,
    );
    return row;
  }

  async #toggle(entry, detail, reload, leave) {
    if (!detail.hidden) {
      detail.hidden = true;
      return;
    }
    detail.hidden = false;
    replace(detail, h('div', { class: 'field-note' }, 'Reading the snapshot…'));
    let details;
    try {
      details = await call('snapshotDetails', { sha: entry.sha });
    } catch (error) {
      replace(detail, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
      return;
    }
    const differing = details.files.filter((file) => file.differsFromNow);
    replace(
      detail,
      h(
        'div',
        { class: 'snapshot-files' },
        details.files.map((file) =>
          h('div', { class: 'snapshot-file' }, h('span', { class: STATUS_TAGS[file.status] ?? 'tag' }, STATUS[file.status] ?? file.status), h('span', { class: 'mono grow' }, file.path), file.differsFromNow ? h('span', { class: 'tag amber', title: 'The file on disk is different now' }, 'differs from now') : h('span', { class: 'muted' }, 'same as now')),
        ),
      ),
      h(
        'div',
        { class: 'snapshot-actions' },
        button('Delete', { small: true, kind: 'ghost danger', iconName: 'trash', onClick: async () => (await this.#app.act(() => call('snapshotRemove', { sha: entry.sha }), 'Deleted.')) && reload() }),
        button(differing.length ? `Restore ${plural(differing.length, 'file')}…` : 'Nothing to restore', {
          small: true,
          kind: 'primary',
          iconName: 'history',
          disabled: !differing.length,
          onClick: () => leave(() => this.#app.restorer.open({ sha: entry.sha, message: `${entry.label} (snapshot, ${timeAgo(entry.date)})`, files: differing.map((file) => ({ path: file.path })) })),
        }),
      ),
    );
  }

  async #removeAll(data, reload) {
    const ok = await confirm({
      title: `Delete all ${plural(data.snapshots.length, 'snapshot')}?`,
      description: 'The saved copies of uncommitted work can no longer be restored from the app. Your files, branches and stashes do not change.',
      confirmLabel: 'Delete all',
      danger: true,
    });
    if (ok && (await this.#app.act(() => call('snapshotRemove', { all: true }), 'Deleted.'))) reload();
  }
}
