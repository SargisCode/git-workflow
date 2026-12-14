import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, showError } from './ui.js';

const ACTIONS = [
  { value: 'pick', label: 'Keep' },
  { value: 'reword', label: 'Reword' },
  { value: 'squash', label: 'Squash into previous' },
  { value: 'fixup', label: 'Fixup into previous' },
  { value: 'drop', label: 'Drop' },
];

export class RewriteDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open(baseCommit) {
    let plan;
    try {
      plan = await call('rewritePlan', { base: baseCommit.sha });
    } catch (error) {
      showError(error);
      return;
    }
    if (!plan.supported) {
      showError(new Error('Editing history needs Git 2.40 or newer. Update Git, then try again.'));
      return;
    }
    const byId = new Map(plan.commits.map((commit) => [commit.sha, commit]));
    let rows = plan.commits.map((commit) => ({ sha: commit.sha, action: 'pick', message: commit.message }));
    let keepBackup = true;
    const list = h('div', { class: 'rewrite-list' });
    const summary = h('div', { class: 'rewrite-summary' });

    const previousKept = (index) => {
      for (let at = index - 1; at >= 0; at -= 1) if (rows[at].action !== 'drop') return rows[at];
      return null;
    };
    const firstChange = () => rows.findIndex((row, index) => row.sha !== plan.commits[index].sha || row.action !== 'pick' || (row.action === 'reword' && row.message !== byId.get(row.sha).message));
    const problems = () => {
      const kept = rows.filter((row) => row.action !== 'drop');
      if (!kept.length) return 'Keep at least one commit.';
      if (kept[0].action === 'squash' || kept[0].action === 'fixup') return 'The first kept commit cannot be squashed or fixed up.';
      if (rows.some((row) => (row.action === 'reword' || row.action === 'squash') && !row.message.trim())) return 'Every reworded or squashed commit needs a message.';
      return null;
    };
    const setAction = (index, action) => {
      const row = rows[index];
      if (action === 'squash') {
        const target = previousKept(index);
        row.message = target ? `${target.action === 'reword' || target.action === 'squash' ? target.message : byId.get(target.sha).message}\n\n${byId.get(row.sha).message}` : byId.get(row.sha).message;
      } else if (action === 'reword' && row.action !== 'reword') {
        row.message = byId.get(row.sha).message;
      }
      row.action = action;
      draw();
    };
    const move = (index, delta) => {
      const target = index + delta;
      if (target < 0 || target >= rows.length) return;
      [rows[index], rows[target]] = [rows[target], rows[index]];
      draw();
    };

    const draw = () => {
      replace(
        list,
        rows.map((row, index) => {
          const commit = byId.get(row.sha);
          const select = h(
            'select',
            { class: 'rewrite-action', 'aria-label': `What to do with ${commit.short}`, onChange: () => setAction(index, select.value) },
            ACTIONS.map((action) => h('option', { value: action.value, selected: action.value === row.action || undefined }, action.label)),
          );
          const editor =
            row.action === 'reword' || row.action === 'squash'
              ? h('textarea', {
                  class: 'rewrite-message',
                  rows: Math.min(8, Math.max(3, row.message.split('\n').length + 1)),
                  'aria-label': row.action === 'squash' ? 'Message of the combined commit' : 'New message',
                  onInput: (event) => {
                    row.message = event.target.value;
                    drawSummary();
                  },
                }, row.message)
              : null;
          return h(
            'div',
            { class: `rewrite-row ${row.action}` },
            h(
              'div',
              { class: 'rewrite-line' },
              h('span', { class: 'rewrite-move' }, button('', { small: true, kind: 'ghost', iconName: 'arrowUp', title: 'Move earlier', disabled: index === 0, onClick: () => move(index, -1) }), button('', { small: true, kind: 'ghost', iconName: 'arrowDown', title: 'Move later', disabled: index === rows.length - 1, onClick: () => move(index, 1) })),
              select,
              h('span', { class: 'mono rewrite-sha' }, commit.short),
              h('span', { class: 'rewrite-subject grow', title: commit.message }, commit.subject),
              commit.published ? h('span', { class: 'tag amber', title: 'This commit is already on a remote' }, 'pushed') : null,
              h('span', { class: 'list-meta' }, commit.author),
            ),
            row.action === 'squash' ? h('div', { class: 'list-meta rewrite-hint' }, 'Combined with the kept commit above it. Edit the message of the combined commit:') : null,
            row.action === 'fixup' ? h('div', { class: 'list-meta rewrite-hint' }, 'Combined with the kept commit above it, keeping that commit’s message.') : null,
            editor,
          );
        }),
      );
      drawSummary();
    };

    const drawSummary = () => {
      const kept = rows.filter((row) => row.action === 'pick' || row.action === 'reword').length;
      const dropped = rows.filter((row) => row.action === 'drop').length;
      const combined = rows.filter((row) => row.action === 'squash' || row.action === 'fixup').length;
      const start = firstChange();
      let from = start;
      if (from >= 0 && (rows[from].action === 'squash' || rows[from].action === 'fixup')) {
        const target = previousKept(from);
        if (target) from = Math.min(from, rows.indexOf(target));
      }
      const touched = from < 0 ? [] : plan.commits.slice(from);
      const pushed = touched.filter((commit) => commit.published).length;
      const problem = problems();
      replace(
        summary,
        h('div', {}, start < 0 ? 'No changes yet.' : `Result: ${plural(kept, 'commit')} instead of ${plural(rows.length, 'commit')}${dropped ? ` · ${dropped} dropped` : ''}${combined ? ` · ${combined} combined` : ''}.`),
        problem ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, problem)) : null,
        pushed
          ? h('div', { class: 'banner' }, icon('alert'), h('span', { class: 'grow' }, `${plural(pushed, 'commit')} being rewritten ${pushed === 1 ? 'is' : 'are'} already on a remote. Afterwards you will need Force push, and anyone else using ${plan.branch} has to update their copy.`))
          : null,
      );
      summary.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const backupBox = h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: true, onChange: (event) => (keepBackup = event.target.checked) }), h('span', {}, 'Keep a backup branch of the current history'));
    const body = h(
      'div',
      { class: 'rewrite' },
      h('p', { class: 'list-meta' }, `Commits on ${plan.branch} after ${baseCommit.short ?? baseCommit.sha.slice(0, 7)} “${baseCommit.subject ?? ''}”, oldest first. Reorder them with the arrows and choose what happens to each one. Nothing changes until you click Rewrite history, and if any commit conflicts in the new order, nothing changes at all.`),
      list,
      summary,
      backupBox,
    );
    draw();
    await dialog({
      title: 'Edit history',
      body,
      wide: true,
      size: 'xl',
      initialFocus: null,
      actions: [
        { label: 'Cancel', value: () => null },
        {
          label: 'Rewrite history',
          primary: true,
          disabled: () => firstChange() < 0 || Boolean(problems()),
          value: async () => {
            const kept = rows.filter((row) => row.action !== 'drop').length;
            const ok = await confirm({
              title: `Rewrite the history of ${plan.branch}?`,
              description: `The ${plural(rows.length, 'commit')} after the starting point become ${plural(kept, 'commit')}. ${keepBackup ? 'The current history is kept on a backup branch.' : 'No backup branch is kept; the old commits stay reachable only through the reflog for a while.'}`,
              confirmLabel: 'Rewrite history',
              danger: true,
            });
            if (!ok) return undefined;
            const done = await this.#app.act(
              () => call('rewriteHistory', { base: plan.base, head: plan.head, backup: keepBackup, steps: rows.map((row) => ({ sha: row.sha, action: row.action, ...(row.action === 'reword' || row.action === 'squash' ? { message: row.message } : {}) })) }),
              'History rewritten.',
            );
            return done ? true : undefined;
          },
        },
      ],
    });
  }
}
