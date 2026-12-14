import { diffView } from '../diff.js';
import { button, h, icon, replace } from '../dom.js';
import { fullDate, timeAgo } from '../format.js';
import { confirmWithPreview } from '../impact.js';

export class StashesView {
  #app;
  #selected = null;

  constructor(app) {
    this.#app = app;
  }

  title() {
    return 'Stashes';
  }

  render(root) {
    const stashes = this.#app.stashes;
    if (!stashes.some((entry) => entry.ref === this.#selected)) this.#selected = stashes[0]?.ref ?? null;
    const diff = h('div', { class: 'pane-body' });
    const list = h('div', { class: 'pane-body' });
    const head = h(
      'div',
      { class: 'pane-head' },
      h('span', { class: 'pane-title' }, 'Stashes', h('span', { class: 'badge' }, stashes.length)),
      button('Stash changes', { small: true, iconName: 'plus', onClick: () => this.#app.command('stash') }),
    );
    if (stashes.length === 0) {
      list.append(h('div', { class: 'empty-state' }, icon('stash'), h('strong', {}, 'No stashes'), 'Stash changes to set them aside and get a clean working tree.'));
    }
    for (const entry of stashes) {
      list.append(
        h(
          'div',
          { class: `list-row${entry.ref === this.#selected ? ' active' : ''}`, onClick: () => ((this.#selected = entry.ref), this.render(root)) },
          icon('stash'),
          h(
            'div',
            { class: 'list-main' },
            h('div', { class: 'list-title', title: entry.subject }, entry.subject.replace(/^(WIP on|On) [^:]+: /, '')),
            h('div', { class: 'list-meta' }, h('span', { class: 'sha' }, entry.ref), entry.branch ? h('span', { class: 'tag violet' }, entry.branch) : null, h('span', { title: fullDate(entry.date) }, timeAgo(entry.date))),
          ),
        ),
      );
    }
    const selected = stashes.find((entry) => entry.ref === this.#selected);
    const actions = selected
      ? h(
          'div',
          { class: 'toolbar-right' },
          button('Apply', { small: true, title: 'Apply and keep the stash', onClick: () => this.#app.act(() => this.#app.call('stashApply', { ref: selected.ref }), 'Applied.') }),
          button('Pop', { small: true, kind: 'primary', title: 'Apply and remove the stash', onClick: () => this.#app.act(() => this.#app.call('stashPop', { ref: selected.ref }), 'Popped.') }),
          button('Drop', {
            small: true,
            kind: 'ghost danger',
            iconName: 'trash',
            onClick: async () => {
              const ok = await confirmWithPreview({ request: { action: 'stashDrop', ref: selected.ref }, title: `Drop ${selected.ref}?`, description: 'The stashed changes are deleted from the stash list.', confirmLabel: 'Drop' });
              if (ok) await this.#app.act(() => this.#app.call('stashDrop', { ref: selected.ref }), 'Dropped.');
            },
          }),
        )
      : null;
    replace(
      root,
      h(
        'div',
        { class: 'split-view' },
        h('div', { class: 'pane' }, head, list),
        h('div', { class: 'pane diff-pane' }, h('div', { class: 'pane-head' }, h('span', { class: 'pane-title diff-path' }, selected ? selected.ref : 'Diff'), actions), diff),
      ),
    );
    if (!selected) {
      diff.append(h('div', { class: 'empty-state' }, icon('stash'), h('strong', {}, 'Nothing selected')));
      return;
    }
    replace(diff, diffView({ load: (options) => this.#app.call('stashDiff', { ref: selected.ref, ...options }), images: { old: `${selected.ref}^1`, new: selected.ref } }));
  }
}
