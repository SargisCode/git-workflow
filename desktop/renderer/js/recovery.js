import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { fullDate, timeAgo } from './format.js';
import { confirm, dialog } from './ui.js';

function row(entry, title, actions) {
  return h(
    'div',
    { class: 'recovery-row' },
    h('div', { class: 'list-main' }, h('span', { class: 'list-title', title }, title), h('span', { class: 'list-meta' }, h('span', { class: 'sha' }, entry.short), entry.author ? h('span', {}, entry.author) : null, h('span', { title: fullDate(entry.date) }, timeAgo(entry.date)))),
    h('div', { class: 'recovery-actions' }, actions),
  );
}

function section(heading, detail, rows, empty) {
  return h('div', { class: 'recovery-section' }, h('div', { class: 'recovery-head' }, h('strong', {}, heading), h('span', { class: 'muted' }, detail)), rows.length ? rows : h('div', { class: 'field-note' }, icon('check'), empty));
}

export class RecoveryDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open() {
    const body = h('div', { class: 'recovery' }, h('div', { class: 'field-note' }, 'Looking for things that can still be brought back…'));
    let finish = () => {};
    const leave = (next) => (finish(null), next());
    const branchFrom = (entry, name) => leave(() => this.#app.newBranch({ name, from: entry.sha, commit: { sha: entry.sha, short: entry.short, subject: entry.subject, date: entry.date } }));
    const open = (entry) => leave(() => this.#app.openCommit(entry.sha));
    const load = async () => {
      let found;
      try {
        found = await call('recoveryList');
      } catch (error) {
        replace(body, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      replace(
        body,
        section(
          'Backup branches',
          'Kept by Edit history before it rewrote a branch.',
          found.backups.map((entry) =>
            row(entry, entry.name, [
              button('Open', { small: true, kind: 'ghost', iconName: 'eye', title: 'Show this backup in History', onClick: () => open(entry) }),
              button('Delete…', { small: true, kind: 'ghost danger', iconName: 'trash', title: 'Delete this backup branch', onClick: () => leave(() => this.#app.deleteBranch(entry.name)) }),
            ]),
          ),
          'No backup branches.',
        ),
        section(
          'Dropped stashes',
          'Stashes that were dropped or popped, until Git cleans them up.',
          found.stashes.map((entry) =>
            row(entry, entry.subject, [
              button('Restore stash', {
                small: true,
                iconName: 'stash',
                title: 'Put this stash back in the stash list; your files do not change',
                onClick: async () => {
                  const ok = await confirm({ title: 'Restore this stash?', description: `“${entry.subject}” is added back to the stash list. Your files and branches do not change; apply it from Stashes when you are ready.`, confirmLabel: 'Restore stash' });
                  if (ok && (await this.#app.act(() => call('recoverStash', { sha: entry.sha }), 'Restored.'))) load();
                },
              }),
            ]),
          ),
          'No dropped stashes found.',
        ),
        section(
          'Commits on no branch',
          'For example after a reset, an undo, a deleted branch or a rebase. Only the newest commit of each lost line is listed.',
          found.commits.map((entry) =>
            row(entry, entry.subject, [
              button('Open', { small: true, kind: 'ghost', iconName: 'eye', title: 'Show this commit and the ones before it in History', onClick: () => open(entry) }),
              button('Recovery branch…', { small: true, iconName: 'branch', title: 'Create a branch at this commit; nothing else changes', onClick: () => branchFrom(entry, `recovery/${entry.short}`) }),
            ]),
          ),
          'No lost commits found.',
        ),
        h(
          'div',
          { class: 'recovery-section' },
          h('div', { class: 'recovery-head' }, h('strong', {}, 'Uncommitted work'), h('span', { class: 'muted' }, 'Git keeps no copy of changes that were never committed. Snapshots can save them automatically.'), h('span', { class: 'spacer' }), button('Open snapshots…', { small: true, iconName: 'history', onClick: () => leave(() => this.#app.snapshots.open()) })),
        ),
        h('div', { class: 'field-note' }, icon('info'), 'Git removes unreachable objects after a while (usually two weeks to 90 days), so recover what you need soon. ', button('Open reflog…', { small: true, kind: 'ghost', onClick: () => leave(() => this.#app.reflog.open()) })),
      );
    };
    load();
    await dialog({
      title: 'Recovery Center',
      description: 'Things Git still has that are no longer on a branch. Restoring never resets or overwrites anything: it creates a branch or a stash entry.',
      body,
      size: 'xl',
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
      bind: (done) => (finish = done),
    });
  }
}
