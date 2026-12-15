import { call } from './api.js';
import { diffView } from './diff.js';
import { fileLabel, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog } from './ui.js';

const TARGETS = [
  { target: 'worktree', label: 'Working tree', detail: 'The files on disk change. What is staged stays as it is.' },
  { target: 'index', label: 'Staging area', detail: 'Only the staged version changes. The files on disk stay as they are.' },
  { target: 'both', label: 'Both', detail: 'The files on disk and the staged version both match the commit.' },
];

const CHANGE = {
  update: { text: 'changes', tone: 'blue' },
  create: { text: 'comes back', tone: 'green' },
  remove: { text: 'is removed', tone: 'red' },
  same: { text: 'already matches', tone: '' },
};

function lossOf(file, target) {
  if (file.untracked) return 'an untracked file with this name is replaced';
  const parts = [];
  if (target !== 'index' && file.unstaged) parts.push('unstaged changes');
  if (target !== 'worktree' && file.staged) parts.push('staged changes');
  return `${parts.join(' and ')} ${parts.length > 1 ? 'are' : 'is'} lost`;
}

export class RestoreDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open(source, only = null) {
    let commit = source;
    if (!Array.isArray(commit?.files) || typeof commit.message !== 'string') {
      try {
        commit = await call('commitDetails', { sha: source.sha });
      } catch (error) {
        this.#app.error(error);
        return;
      }
    }
    if (commit.files.length === 0) {
      this.#app.error(new Error('This commit changes no files, so there is nothing to restore from it.'));
      return;
    }
    const isolated = this.#app.state?.repository?.stagingMode === 'isolated';
    const candidates = commit.files.map((file) => file.path);
    const selected = new Set(only && candidates.includes(only) ? [only] : candidates);
    let target = 'worktree';
    let preview = null;
    let focused = only ?? null;
    let token = 0;
    const choices = h('div', { class: 'choice-list restore-targets' });
    const list = h('div', { class: 'card restore-files' });
    const warning = h('div', {});
    const diffBox = h('div', { class: 'restore-diff' });

    const drawChoices = () =>
      replace(
        choices,
        TARGETS.map((entry) => {
          const blocked = isolated && entry.target !== 'worktree';
          return h(
            'label',
            { class: `choice-card${entry.target === target ? ' selected' : ''}${blocked ? ' disabled' : ''}` },
            h('input', { type: 'radio', name: 'restore-target', checked: entry.target === target, disabled: blocked, onChange: () => ((target = entry.target), drawChoices(), refresh()) }),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, entry.label), h('div', { class: 'list-meta' }, blocked ? 'Not available with isolated staging. Restore the working tree, then stage for the component.' : entry.detail)),
          );
        }),
      );

    const drawList = () => {
      const byPath = new Map((preview?.files ?? []).map((file) => [file.path, file]));
      const all = candidates.every((file) => selected.has(file));
      replace(
        list,
        h(
          'div',
          { class: 'card-head' },
          h('span', { class: 'grow' }, `${plural(selected.size, 'file')} of ${candidates.length} chosen`),
          h('button', { type: 'button', class: 'btn small ghost', onClick: () => (candidates.forEach((file) => (all ? selected.delete(file) : selected.add(file))), refresh()) }, all ? 'Select none' : 'Select all'),
        ),
        candidates.map((file) => {
          const info = selected.has(file) ? byPath.get(file) : null;
          const change = info ? CHANGE[info.change] : null;
          return h(
            'div',
            { class: `file-row restore-row${file === focused ? ' active' : ''}`, onClick: () => ((focused = file), drawList(), showDiff()) },
            h('input', { type: 'checkbox', checked: selected.has(file), onClick: (event) => event.stopPropagation(), onChange: (event) => (event.target.checked ? selected.add(file) : selected.delete(file), refresh()) }),
            h('span', { class: 'grow restore-path' }, fileLabel(file)),
            info?.uncommitted ? h('span', { class: 'tag red', title: lossOf(info, target) }, 'uncommitted work lost') : null,
            change ? h('span', { class: `tag ${change.tone}` }, change.text) : null,
          );
        }),
      );
    };

    const drawWarning = () => {
      const lost = (preview?.files ?? []).filter((file) => file.uncommitted);
      replace(
        warning,
        lost.length
          ? h(
              'div',
              { class: 'banner error' },
              icon('alert'),
              h('div', { class: 'grow' }, h('strong', {}, `${plural(lost.length, 'file')} with uncommitted work would be overwritten:`), h('ul', { class: 'restore-lost' }, lost.map((file) => h('li', {}, `${file.path}: ${lossOf(file, target)}`)))),
            )
          : null,
      );
    };

    const showDiff = async () => {
      if (!focused || !selected.has(focused)) return replace(diffBox, h('div', { class: 'diff-note' }, 'Click a file to see how it changes.'));
      const side = target === 'index' ? 'index' : 'worktree';
      replace(
        diffBox,
        h(
          'div',
          { class: 'card' },
          diffView({
            load: (options) => call('restoreDiff', { sha: commit.sha, path: focused, target: side, ...options }),
            images: { old: side === 'index' ? ':' : 'worktree', new: commit.sha },
            empty: 'This file already matches the commit.',
          }),
        ),
      );
    };

    const refresh = async () => {
      preview = null;
      drawList();
      drawWarning();
      list.dispatchEvent(new Event('change', { bubbles: true }));
      if (selected.size === 0) return replace(diffBox);
      const mine = ++token;
      const paths = [...selected];
      const wanted = target;
      try {
        const result = await call('restorePreview', { sha: commit.sha, paths, target: wanted });
        if (mine !== token) return;
        preview = result;
      } catch (error) {
        if (mine === token) replace(warning, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      drawList();
      drawWarning();
      list.dispatchEvent(new Event('change', { bubbles: true }));
      showDiff();
    };

    drawChoices();
    refresh();
    const changing = () => (preview?.files ?? []).filter((file) => file.change !== 'same');
    const go = await dialog({
      title: `Restore files from ${commit.sha.slice(0, 7)}`,
      description: `Make the chosen files match “${commit.message.split('\n')[0]}”. Only those files change; the branch and other files stay as they are.`,
      wide: true,
      size: 'xl',
      body: [list, choices, warning, diffBox],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Restore', primary: true, kind: 'danger filled', disabled: () => !preview || changing().length === 0, value: () => preview },
      ],
    });
    if (!go) return;
    const lost = go.files.filter((file) => file.uncommitted);
    if (lost.length) {
      const names = lost.map((file) => file.path).slice(0, 6).join(', ');
      const more = lost.length > 6 ? ` and ${lost.length - 6} more` : '';
      const safety = this.#app.snapshots?.enabledFor(this.#app.state?.repository.root) ? 'A snapshot of it is saved first, so you can bring it back from Repository → Snapshots.' : 'Git cannot bring this work back. Stash or commit it first if you might need it.';
      const sure = await confirm({
        title: `Overwrite uncommitted work in ${plural(lost.length, 'file')}?`,
        description: `${names}${more}. ${safety}`,
        confirmLabel: 'Overwrite and restore',
        danger: true,
      });
      if (!sure) return;
    }
    await this.#app.act(
      () => call('restore', { sha: commit.sha, paths: go.files.map((file) => file.path), target: go.target, acknowledged: lost.map((file) => file.path) }),
      'Restored.',
    );
  }
}
