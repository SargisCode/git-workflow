import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, showError } from './ui.js';

const CREATE_MODES = [
  { mode: 'new', label: 'New branch', detail: 'Start a new branch in the worktree.' },
  { mode: 'existing', label: 'Existing branch', detail: 'Check out a local branch that no other worktree has checked out.' },
  { mode: 'detached', label: 'Detached commit', detail: 'Check out a commit without a branch, for example to look at an old version.' },
];

const CHANGE_LABEL = { '??': 'untracked', ' M': 'modified', 'M ': 'staged', MM: 'staged and modified', 'A ': 'added', ' D': 'deleted', 'D ': 'staged deletion' };

const baseName = (folder) => folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder;
const parentOf = (folder) => folder.replace(/[\\/][^\\/]+[\\/]?$/, '') || folder;
const separator = (folder) => (folder.includes('\\') && !folder.includes('/') ? '\\' : '/');
const slug = (text) => text.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'worktree';

export class WorktreesDialog {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open() {
    const body = h('div', { class: 'tag-list worktree-list' });
    let worktrees = [];
    const load = async () => {
      try {
        ({ worktrees } = await call('worktrees'));
      } catch (error) {
        replace(body, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      replace(body, worktrees.map((entry) => this.#row(entry, load, () => close(true))));
      body.dispatchEvent(new Event('change', { bubbles: true }));
    };
    let close = () => {};
    await load();
    await dialog({
      title: 'Worktrees',
      description: 'Each worktree is a separate folder with its own checked-out branch, sharing this repository’s history. Work on two branches at once without stashing.',
      body,
      wide: true,
      size: 'xl',
      initialFocus: null,
      bind: (finish) => (close = finish),
      actions: [
        { label: 'Forget stale…', disabled: () => !worktrees.some((entry) => entry.prunable), value: async () => ((await this.#prune()) && load(), undefined) },
        { label: 'New worktree…', value: async () => ((await this.#create(worktrees)) && load(), undefined) },
        { label: 'Close', primary: true, value: () => true },
      ],
    });
  }

  #row(entry, reload, closeList) {
    const tags = [
      entry.main ? h('span', { class: 'tag' }, 'main') : null,
      entry.current ? h('span', { class: 'tag green' }, 'open here') : null,
      entry.locked ? h('span', { class: 'tag amber', title: entry.locked }, 'locked') : null,
      entry.prunable ? h('span', { class: 'tag red', title: entry.prunable }, 'folder missing') : null,
    ];
    const removable = !entry.main && !entry.current && !entry.locked;
    return h(
      'div',
      { class: 'tag-row worktree-row' },
      icon(entry.main ? 'repo' : 'folder'),
      h(
        'div',
        { class: 'list-main' },
        h('div', { class: 'list-title' }, h('span', {}, entry.branch ?? `detached at ${entry.head?.slice(0, 7) ?? '?'}`), tags),
        h('div', { class: 'list-meta selectable' }, h('span', { class: 'mono' }, entry.path)),
      ),
      !entry.current && entry.exists
        ? button('Open', { small: true, title: 'Open this worktree in git-workflow', onClick: () => (closeList(), this.#app.openRepository(entry.path)) })
        : null,
      removable
        ? h('button', { type: 'button', class: 'btn small ghost danger', title: 'Remove this worktree', onClick: async () => (await this.#remove(entry)) && reload() }, icon('trash'))
        : null,
    );
  }

  async #create(worktrees) {
    let branches;
    try {
      branches = (await call('branches')).local;
    } catch (error) {
      showError(error);
      return false;
    }
    const busy = new Map(worktrees.filter((entry) => entry.branch).map((entry) => [entry.branch, entry.path]));
    const main = worktrees.find((entry) => entry.main)?.path ?? '';
    const current = this.#app.state?.repository?.branch ?? 'HEAD';
    let mode = 'new';
    let parent = parentOf(main);
    let nameTouched = false;
    const name = h('input', { type: 'text', placeholder: 'feature/my-change', spellcheck: 'false', autocomplete: 'off' });
    const base = h('input', { type: 'text', value: current, spellcheck: 'false', autocomplete: 'off' });
    const free = branches.filter((branch) => !busy.has(branch.name));
    const picker = h(
      'select',
      {},
      branches.map((branch) => h('option', { value: branch.name, disabled: busy.has(branch.name) }, busy.has(branch.name) ? `${branch.name} (checked out in ${baseName(busy.get(branch.name))})` : branch.name)),
    );
    if (free[0]) picker.value = free[0].name;
    const folder = h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off' });
    const where = h('div', { class: 'field-note mono selectable' });
    const choices = h('div', { class: 'choice-list' });
    const fields = h('div', {});
    const branchName = () => (mode === 'new' ? name.value.trim() : mode === 'existing' ? picker.value : '');
    const target = () => `${parent}${separator(parent)}${folder.value.trim()}`;
    const suggest = () => {
      if (nameTouched) return;
      const label = mode === 'detached' ? `${baseName(main)}-${slug(base.value.trim()).slice(0, 12)}` : `${baseName(main)}-${slug(branchName())}`;
      folder.value = label;
    };
    const drawWhere = () => replace(where, `Folder: ${target()}`);
    folder.addEventListener('input', () => ((nameTouched = true), drawWhere()));
    for (const input of [name, base, picker]) input.addEventListener(input === picker ? 'change' : 'input', () => (suggest(), drawWhere()));
    const drawFields = () =>
      replace(
        fields,
        mode === 'new' ? [h('label', { class: 'field' }, 'Branch name', name), h('label', { class: 'field' }, 'Starts from', base)] : null,
        mode === 'existing' ? h('label', { class: 'field' }, 'Branch', free.length ? picker : h('div', { class: 'field-note' }, 'Every local branch is already checked out in a worktree. Create a new branch instead.')) : null,
        mode === 'detached' ? h('label', { class: 'field' }, 'Commit, tag or branch', base) : null,
      );
    const drawChoices = () =>
      replace(
        choices,
        CREATE_MODES.map((entry) =>
          h(
            'label',
            { class: `choice-card${entry.mode === mode ? ' selected' : ''}` },
            h('input', { type: 'radio', name: 'worktree-mode', checked: entry.mode === mode, onChange: () => ((mode = entry.mode), drawChoices(), drawFields(), suggest(), drawWhere()) }),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, entry.label), h('div', { class: 'list-meta' }, entry.detail)),
          ),
        ),
      );
    drawChoices();
    drawFields();
    suggest();
    drawWhere();
    const chooseParent = button('Choose…', {
      small: true,
      onClick: async (event) => {
        event.preventDefault();
        const chosen = await call('worktree.chooseFolder', { current: parent }).catch((error) => (showError(error), null));
        if (chosen) {
          parent = chosen;
          drawWhere();
        }
      },
    });
    const openAfter = h('input', { type: 'checkbox' });
    const request = await dialog({
      title: 'New worktree',
      description: 'The worktree gets its own folder next to this repository. Commits made there land in this repository’s history.',
      wide: true,
      initialFocus: name,
      body: [
        choices,
        fields,
        h('label', { class: 'field' }, 'Folder name', h('div', { class: 'input-row' }, folder, chooseParent)),
        where,
        h('label', { class: 'check-row' }, openAfter, h('span', {}, 'Open the worktree after creating it')),
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        {
          label: 'Create worktree',
          primary: true,
          disabled: () => !folder.value.trim() || (mode === 'new' && (!name.value.trim() || !base.value.trim())) || (mode === 'existing' && !free.length) || (mode === 'detached' && !base.value.trim()),
          value: () => ({ path: target(), mode, branch: branchName() || undefined, base: mode === 'existing' ? undefined : base.value.trim() }),
        },
      ],
    });
    if (!request) return false;
    const result = await this.#app.act(() => call('createWorktree', request), 'Worktree created.');
    if (result && openAfter.checked) await this.#app.openRepository(result.worktree?.path ?? request.path);
    return Boolean(result);
  }

  async #remove(entry) {
    let preview;
    try {
      preview = await call('worktreeRemovePreview', { path: entry.path });
    } catch (error) {
      showError(error);
      return false;
    }
    const dirty = preview.total > 0;
    const methods = [
      dirty ? { method: 'stash', label: 'Stash the changes, then remove', detail: 'Your changes, including new files, are saved in the stash list of this repository first. Ignored files are deleted with the folder.' } : null,
      preview.trash ? { method: 'trash', label: 'Move the folder to the Trash', detail: 'Everything in the folder, including ignored files, can be put back from the Trash.' } : null,
      dirty ? null : { method: 'remove', label: 'Delete the folder', detail: preview.ignored ? `The folder is deleted, with ${plural(preview.ignored, 'ignored file')}.` : 'The folder is deleted. It has no changes.' },
      dirty ? { method: 'force', label: 'Delete everything permanently', detail: 'The folder is deleted with all uncommitted changes. They cannot be recovered.', danger: true } : null,
    ].filter(Boolean);
    let method = methods[0].method;
    const choices = h('div', { class: 'choice-list' });
    const draw = () => {
      replace(
        choices,
        methods.map((entry) =>
          h(
            'label',
            { class: `choice-card${entry.method === method ? ' selected' : ''}${entry.danger ? ' danger' : ''}` },
            h('input', { type: 'radio', name: 'worktree-remove', checked: entry.method === method, onChange: () => ((method = entry.method), draw()) }),
            h('div', { class: 'list-main' }, h('div', { class: 'list-title' }, entry.label), h('div', { class: 'list-meta' }, entry.detail)),
          ),
        ),
      );
      choices.dispatchEvent(new Event('change', { bubbles: true }));
    };
    draw();
    const changes = dirty
      ? h(
          'div',
          { class: 'card worktree-changes' },
          h('div', { class: 'card-head' }, `${plural(preview.total, 'uncommitted change')}`),
          preview.changes.map((change) => h('div', { class: 'file-row' }, h('span', { class: 'tag' }, CHANGE_LABEL[change.code] ?? change.code.trim()), h('span', { class: 'grow worktree-path' }, change.path))),
          preview.total > preview.changes.length ? h('div', { class: 'field-note' }, `and ${preview.total - preview.changes.length} more`) : null,
        )
      : null;
    const go = await dialog({
      title: `Remove the worktree “${baseName(preview.path)}”?`,
      description: `${preview.path}${preview.branch ? ` · ${preview.branch} stays as a branch` : ''}. The repository and its history are not affected.`,
      wide: true,
      body: [
        dirty ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `This worktree has ${plural(preview.total, 'uncommitted change')}. Removing it by force destroys them permanently.`)) : null,
        changes,
        preview.ignored ? h('div', { class: 'field-note' }, `${plural(preview.ignored, 'ignored file')} (for example ${preview.ignoredSample.slice(0, 3).join(', ')}) ${preview.ignored === 1 ? 'is' : 'are'} in the folder too.`) : null,
        preview.staging.length ? h('div', { class: 'field-note' }, `Its isolated staging ${plural(preview.staging.length, 'area')} (${preview.staging.join(', ')}) ${preview.staging.length === 1 ? 'is' : 'are'} discarded.`) : null,
        choices,
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Remove', primary: true, kind: 'danger filled', value: () => method },
      ],
    });
    if (!go) return false;
    if (go === 'force') {
      const sure = await confirm({
        title: `Permanently delete ${plural(preview.total, 'uncommitted change')}?`,
        description: `The folder ${preview.path} is deleted with everything in it. Git cannot bring these changes back.`,
        confirmLabel: 'Delete permanently',
        danger: true,
      });
      if (!sure) return false;
    }
    return Boolean(await this.#app.act(() => call('removeWorktree', { path: preview.path, method: go, fingerprint: preview.fingerprint }), 'Worktree removed.'));
  }

  async #prune() {
    let preview;
    try {
      preview = await call('worktreePrunePreview');
    } catch (error) {
      showError(error);
      return false;
    }
    const sure = await confirm({
      title: `Forget ${plural(preview.stale.length, 'stale worktree')}?`,
      description: `${preview.stale.join(' · ')}. Only Git’s record is removed; no files are touched. If a folder is on a drive that is not connected, connect it first instead.`,
      confirmLabel: 'Forget',
    });
    if (!sure) return false;
    return Boolean(await this.#app.act(() => call('pruneWorktrees'), 'Done.'));
  }
}
