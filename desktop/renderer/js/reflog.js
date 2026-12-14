import { call } from './api.js';
import { h, icon, replace } from './dom.js';
import { fullDate, plural, timeAgo } from './format.js';
import { confirm, dialog, showError, toast } from './ui.js';

const PAGE = 100;

const RESET_MODES = [
  { mode: 'soft', label: 'Soft', detail: 'Uncommitted changes are kept. The differences to the entry are staged.' },
  { mode: 'mixed', label: 'Mixed', detail: 'Uncommitted changes are kept. The differences to the entry are left unstaged.' },
  { mode: 'hard', label: 'Hard', detail: 'The working tree is made to match the entry exactly.' },
];

const refLabel = (ref) => (ref === 'HEAD' ? 'HEAD (every checkout, commit and reset)' : ref.replace(/^refs\/heads\//, ''));

export class ReflogDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open() {
    let ref = 'HEAD';
    let entries = [];
    let page = null;
    let close = () => {};
    const picker = h('select', { class: 'reflog-ref', 'aria-label': 'Reference', onChange: (event) => ((ref = event.target.value), (entries = []), load()) });
    const list = h('div', { class: 'tag-list reflog-list', role: 'list' });
    const notes = h('div', {});
    const load = async () => {
      try {
        page = await call('reflog', { ref, skip: entries.length, limit: PAGE });
      } catch (error) {
        replace(list, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      entries.push(...page.entries);
      replace(picker, page.refs.map((entry) => h('option', { value: entry, selected: entry === ref }, refLabel(entry))));
      if (page.hidden !== null) {
        replace(
          notes,
          page.hidden
            ? h('div', { class: 'field-note' }, icon('info'), ` ${plural(page.hidden, 'reflog entry', 'reflog entries')} ${page.hidden === 1 ? 'is' : 'are'} not listed because Git no longer has ${page.hidden === 1 ? 'its commit' : 'their commits'}. ${page.hidden === 1 ? 'It' : 'They'} cannot be recovered.`)
            : null,
        );
      }
      replace(
        list,
        entries.length
          ? [
              ...entries.map((entry) => this.#row(entry, () => close())),
              page.more ? h('button', { type: 'button', class: 'btn small ghost reflog-more', onClick: () => load() }, 'Show older entries') : null,
            ]
          : h('div', { class: 'empty-state small' }, icon('history'), h('strong', {}, 'No reflog entries'), 'Git records here where this reference pointed before each change.'),
      );
    };
    await load();
    await dialog({
      title: 'Reflog',
      description: 'Where HEAD and your branches pointed before each checkout, commit, reset, rebase or merge on this computer. Use it to get back commits that no branch shows any more.',
      body: [h('label', { class: 'field' }, 'Reference', picker), notes, list],
      wide: true,
      initialFocus: null,
      bind: (finish) => (close = () => finish(null)),
      actions: [{ label: 'Close', primary: true, value: () => true }],
    });
  }

  #row(entry, close) {
    return h(
      'div',
      { class: 'tag-row reflog-row', role: 'listitem' },
      icon('history'),
      h(
        'div',
        { class: 'list-main' },
        h('div', { class: 'list-title' }, h('span', { class: 'tag' }, entry.action || 'update'), h('span', { class: 'reflog-message' }, entry.message || entry.subject)),
        h(
          'div',
          { class: 'list-meta' },
          h('span', { class: 'mono' }, entry.selector.replace(/^refs\/heads\//, '')),
          h('span', { class: 'sha' }, entry.short),
          entry.commitSubject && entry.commitSubject !== entry.message ? h('span', { class: 'reflog-subject' }, entry.commitSubject) : null,
          entry.date ? h('span', { title: fullDate(entry.date) }, timeAgo(entry.date)) : null,
        ),
      ),
      h('button', { type: 'button', class: 'btn small ghost', title: `Open ${entry.short} in History`, 'aria-label': `Open ${entry.short} in History`, onClick: () => (close(), this.#app.openCommit(entry.sha)) }, icon('eye')),
      h('button', { type: 'button', class: 'btn small ghost', title: 'Copy the commit ID', 'aria-label': `Copy the commit ID ${entry.short}`, onClick: () => this.#copy(entry.sha) }, icon('copy')),
      h('button', { type: 'button', class: 'btn small', title: 'Create a branch at this entry; nothing else changes', onClick: () => this.#recover(entry) }, icon('branch'), 'Recovery branch…'),
      h('button', { type: 'button', class: 'btn small ghost danger', title: 'Move the current branch to this entry', onClick: () => this.#reset(entry) }, 'Reset…'),
    );
  }

  async #copy(sha) {
    try {
      await call('clipboard.writeText', { text: sha });
      toast('success', 'Copied the commit ID.', { timeout: 2000 });
    } catch (error) {
      showError(error);
    }
  }

  #recover(entry) {
    return this.#app.newBranch({ name: `recovery/${entry.short}`, from: entry.sha, commit: { sha: entry.sha, short: entry.short, subject: entry.commitSubject, date: entry.date } });
  }

  async #reset(entry) {
    let preview;
    try {
      preview = await call('reflogResetPreview', { sha: entry.sha });
    } catch (error) {
      return showError(error);
    }
    const branch = preview.branch ?? 'HEAD';
    if (preview.head === preview.target.sha) return toast('info', `${branch} already points to ${preview.target.short}.`);
    const dirty = preview.changes.tracked + preview.changes.untracked;
    const published = preview.leaving.filter((commit) => commit.published);
    const onlyHere = preview.leaving.filter((commit) => commit.onlyHere);
    let mode = 'mixed';
    const choices = h('div', { class: 'choice-list' });
    const draw = () => {
      replace(
        choices,
        RESET_MODES.map((entry) => {
          const blocked = entry.mode === 'hard' && dirty > 0;
          return h(
            'label',
            { class: `choice-card${entry.mode === mode ? ' selected' : ''}${blocked ? ' disabled' : ''}` },
            h('input', { type: 'radio', name: 'reflog-reset-mode', checked: entry.mode === mode, disabled: blocked, onChange: () => ((mode = entry.mode), draw()) }),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, entry.label), h('div', { class: 'list-meta' }, blocked ? `Not available: you have ${plural(dirty, 'uncommitted change')}. Commit or stash first.` : entry.detail)),
          );
        }),
      );
      choices.dispatchEvent(new Event('change', { bubbles: true }));
    };
    draw();
    const leaving = preview.leaving.length
      ? h(
          'div',
          { class: 'card reflog-leaving' },
          h('div', { class: 'card-head' }, `${plural(preview.leaving.length, 'commit')}${preview.truncated ? '+' : ''} ${preview.leaving.length === 1 && !preview.truncated ? 'leaves' : 'leave'} ${branch}`),
          preview.leaving.map((commit) =>
            h(
              'div',
              { class: 'file-row' },
              h('span', { class: 'sha' }, commit.short),
              h('span', { class: 'grow reflog-subject' }, commit.subject),
              commit.published ? h('span', { class: 'tag amber', title: commit.remoteBranches.join(', ') }, 'pushed') : null,
              commit.onlyHere ? h('span', { class: 'tag red', title: 'No other branch or tag contains it' }, 'only here') : null,
            ),
          ),
        )
      : h('div', { class: 'field-note' }, `No commits leave ${branch}.`);
    const choice = await dialog({
      title: `Reset “${branch}” to ${preview.target.short}?`,
      description: `“${preview.target.subject}” becomes the last commit of ${branch}${preview.arriving ? `, bringing back ${plural(preview.arriving, 'commit')} ${branch} does not have now` : ''}. A recovery branch is safer: it keeps ${branch} as it is.`,
      wide: true,
      body: [
        leaving,
        published.length ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `${plural(published.length, 'commit')} leaving ${branch} ${published.length === 1 ? 'is' : 'are'} already pushed. Publishing the result needs a force push, which rewrites history others may have.`)) : null,
        onlyHere.length ? h('div', { class: 'field-note' }, `${plural(onlyHere.length, 'commit')} would then be reachable only through the reflog, until it expires.`) : null,
        choices,
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Create recovery branch instead…', value: () => 'recover' },
        { label: 'Reset', primary: true, kind: 'danger filled', value: () => mode },
      ],
    });
    if (!choice) return;
    if (choice === 'recover') return this.#recover(entry);
    if (onlyHere.length || published.length) {
      const sure = await confirm({
        title: `Move ${branch} away from ${plural(preview.leaving.length, 'commit')}?`,
        description: [onlyHere.length ? `${plural(onlyHere.length, 'commit')} will only be reachable through the reflog.` : null, published.length ? 'Some of them are already pushed.' : null].filter(Boolean).join(' '),
        confirmLabel: `Reset ${choice}`,
        danger: true,
      });
      if (!sure) return;
    }
    await this.#app.act(() => call('reflogReset', { sha: preview.target.sha, mode: choice }), 'Reset.');
  }
}
