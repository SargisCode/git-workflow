import { call } from './api.js';
import { button, fileLabel, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog } from './ui.js';

const UNITS = ['B', 'KB', 'MB', 'GB'];

function size(bytes) {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${UNITS[unit]}`;
}

const describe = (entry) => (entry.kind === 'directory' ? `folder · ${plural(entry.files, 'file')} · ${size(entry.bytes)}` : entry.kind === 'link' ? 'link (only the link is moved)' : size(entry.bytes));

export class CleanDialog {
  #app;
  #expanded = new Map();

  constructor(app) {
    this.#app = app;
  }

  async open() {
    let preview;
    try {
      preview = await call('cleanPreview');
    } catch (error) {
      this.#app.error(error);
      return;
    }
    if (!preview.trash) {
      await dialog({
        title: 'Cleaning is not available',
        description: 'git-workflow only moves files to the Trash and never deletes them, and the Trash is not available here.',
        actions: [{ label: 'Close', primary: true, value: () => true }],
      });
      return;
    }
    if (!preview.untracked.length && !preview.ignored.length) {
      await dialog({
        title: 'Nothing to clean',
        description: preview.protected.length ? `There are no untracked files. ${plural(preview.protected.length, 'nested repository', 'nested repositories')} ${preview.protected.length === 1 ? 'is' : 'are'} left alone.` : 'There are no untracked or ignored files.',
        actions: [{ label: 'Close', primary: true, value: () => true }],
      });
      return;
    }
    this.#expanded = new Map();
    const selected = new Set(preview.untracked.map((entry) => entry.path));
    let includeIgnored = false;
    const summary = h('div', { class: 'clean-summary' });
    const body = h('div', { class: 'clean-body' });
    const chosen = () => [...preview.untracked, ...(includeIgnored ? preview.ignored : [])].filter((entry) => selected.has(entry.path));
    const draw = () => {
      for (const entry of preview.ignored) if (!includeIgnored) selected.delete(entry.path);
      const picked = chosen();
      const files = picked.reduce((sum, entry) => sum + entry.files, 0);
      const bytes = picked.reduce((sum, entry) => sum + entry.bytes, 0);
      replace(summary, picked.length ? `${plural(picked.length, 'item')} selected · ${plural(files, 'file')} · ${size(bytes)}` : 'Nothing selected');
      replace(
        body,
        this.#section('Untracked', 'Files Git does not track and that no ignore rule covers.', preview.untracked, selected, true, draw),
        preview.ignored.length
          ? h(
              'div',
              { class: 'clean-ignored' },
              h(
                'label',
                { class: 'check-row clean-include' },
                h('input', { type: 'checkbox', checked: includeIgnored, onChange: (event) => ((includeIgnored = event.target.checked), draw()) }),
                h('span', {}, `Also show ignored files for removal (${preview.ignored.length})`),
              ),
              includeIgnored ? this.#section('Ignored', 'Build output, dependencies, logs and local settings. Tools may need them; each one has to be ticked.', preview.ignored, selected, true, draw) : null,
            )
          : null,
        preview.protected.length
          ? this.#section('Left alone', 'Nested repositories are never removed: they have their own history and may hold work that exists nowhere else.', preview.protected, selected, false, draw)
          : null,
        preview.unchecked.length ? this.#section('Too large to check', 'These folders have too many files to check for nested repositories, so they are not offered.', preview.unchecked, selected, false, draw) : null,
      );
      body.dispatchEvent(new Event('change', { bubbles: true }));
    };
    draw();
    const go = await dialog({
      title: 'Clean untracked files',
      description: 'Selected files and folders are moved to the Trash, so you can put them back. Nothing is deleted permanently.',
      wide: true,
      body: [body, summary],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Move to Trash…', primary: true, kind: 'danger filled', disabled: () => chosen().length === 0, value: () => true },
      ],
    });
    if (!go) return;
    const picked = chosen();
    const ignored = picked.filter((entry) => entry.category === 'ignored');
    const sure = await confirm({
      title: `Move ${plural(picked.length, 'item')} to the Trash?`,
      description: `${picked
        .slice(0, 8)
        .map((entry) => entry.path)
        .join(', ')}${picked.length > 8 ? ` and ${picked.length - 8} more` : ''}.${ignored.length ? ` ${plural(ignored.length, 'of them is', 'of them are')} ignored.` : ''} If anything changed since the list was shown, nothing is moved.`,
      confirmLabel: 'Move to Trash',
      danger: true,
    });
    if (!sure) return;
    await this.#app.act(
      () => call('clean', { entries: picked.map((entry) => ({ path: entry.path, fingerprint: entry.fingerprint })), includeIgnored: ignored.length > 0 }),
      'Moved to the Trash.',
    );
  }

  #section(title, note, entries, selected, selectable, redraw) {
    const all = selectable && entries.every((entry) => selected.has(entry.path));
    return h(
      'div',
      { class: 'card clean-section' },
      h(
        'div',
        { class: 'card-head' },
        h('span', { class: 'grow' }, `${title} (${entries.length})`),
        selectable ? button(all ? 'Select none' : 'Select all', { small: true, kind: 'ghost', onClick: () => (entries.forEach((entry) => (all ? selected.delete(entry.path) : selected.add(entry.path))), redraw()) }) : null,
      ),
      h('div', { class: 'field-note clean-note' }, note),
      h('div', { class: 'clean-list' }, entries.map((entry) => this.#row(entry, selected, selectable, redraw))),
    );
  }

  #row(entry, selected, selectable, redraw) {
    const contents = this.#expanded.get(entry.path);
    const toggle = async () => {
      if (this.#expanded.has(entry.path)) {
        this.#expanded.delete(entry.path);
        return redraw();
      }
      try {
        this.#expanded.set(entry.path, await call('cleanContents', { path: entry.path }));
      } catch (error) {
        this.#expanded.set(entry.path, { files: [], error: error.message });
      }
      redraw();
    };
    const inside = contents
      ? h(
          'div',
          { class: 'clean-contents' },
          contents.error ? h('div', { class: 'field-note' }, contents.error) : contents.files.map((file) => h('div', { class: 'clean-file' }, fileLabel(file))),
          contents.truncated ? h('div', { class: 'field-note' }, `Only the first ${contents.files.length} files are shown.`) : null,
        )
      : null;
    return h(
      'div',
      { class: 'clean-item' },
      h(
        'label',
        { class: `file-row clean-row${selectable ? '' : ' locked'}` },
        selectable ? h('input', { type: 'checkbox', checked: selected.has(entry.path), onChange: (event) => (event.target.checked ? selected.add(entry.path) : selected.delete(entry.path), redraw()) }) : icon('lock'),
        icon(entry.kind === 'file' || entry.kind === 'link' ? 'changes' : entry.kind === 'repository' ? 'repo' : 'folder'),
        h('span', { class: 'grow clean-path' }, fileLabel(entry.path)),
        selectable ? h('span', { class: 'list-meta' }, describe(entry)) : entry.kind === 'repository' ? h('span', { class: 'tag' }, 'repository') : null,
        entry.kind === 'directory' && selectable ? button(contents ? 'Hide files' : 'Show files', { small: true, kind: 'ghost', onClick: (event) => (event.preventDefault(), toggle()) }) : null,
      ),
      inside,
    );
  }
}
