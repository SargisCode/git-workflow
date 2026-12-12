import { renderDiff } from '../diff.js';
import { button, fileLabel, h, icon, replace } from '../dom.js';
import { plural, statusLetter } from '../format.js';
import { popover } from '../ui.js';

const draft = { type: null, scope: '', noScope: false, description: '', body: '', footer: '', breaking: false, breakingDescription: '', target: null, showDetails: false };

function chip(letter, title) {
  return h('span', { class: `status-chip ${letter}`, title }, letter);
}

function unstagedChip(file) {
  if (file.conflicted) return chip('X', 'conflict');
  if (file.kind === 'untracked') return chip('U', 'new file');
  return chip(statusLetter(file.change), file.change);
}

function selectionKey(selection) {
  return selection ? `${selection.kind}:${selection.area ?? ''}:${selection.path ?? ''}` : '';
}

export class ChangesView {
  #app;
  #selection = null;
  #diffBody = null;
  #diffHead = null;
  #diffToken = 0;

  constructor(app) {
    this.#app = app;
  }

  title() {
    return 'Changes';
  }

  render(root) {
    const { state } = this.#app;
    const unstaged = state.files.filter((file) => file.unstaged || file.conflicted).sort((a, b) => b.conflicted - a.conflicted);
    this.#reconcileSelection(state, unstaged);

    this.#diffHead = h('div', { class: 'diff-head' });
    this.#diffBody = h('div', { class: 'pane-body' });
    const left = h(
      'div',
      { class: 'pane changes-left' },
      this.#unstagedSection(unstaged),
      this.#stagedSection(state),
      this.#commitBox(state),
    );
    const right = h('div', { class: 'pane diff-pane' }, h('div', { class: 'pane-head' }, this.#diffHead), this.#diffBody);
    replace(root, h('div', { class: 'split-view' }, left, right));
    this.#loadDiff();
  }

  #reconcileSelection(state, unstaged) {
    const selection = this.#selection;
    if (!selection) return;
    const stillThere =
      selection.kind === 'worktree'
        ? unstaged.some((file) => file.path === selection.path)
        : selection.kind === 'staged'
          ? (state.staging.files ?? []).some((file) => file.path === selection.path)
          : (state.staging.areas ?? []).some((area) => area.name === selection.area && area.files.length);
    if (!stillThere) this.#selection = null;
  }

  #select(selection) {
    this.#selection = selection;
    for (const row of document.querySelectorAll('.changes-left .file-row')) {
      row.classList.toggle('active', row.dataset.key === selectionKey(selection));
    }
    this.#loadDiff();
  }

  async #loadDiff() {
    const selection = this.#selection;
    const token = ++this.#diffToken;
    if (!selection) {
      replace(this.#diffHead, h('span', { class: 'pane-title' }, 'Diff'));
      replace(
        this.#diffBody,
        h('div', { class: 'empty-state' }, icon('changes'), h('strong', {}, 'Select a file'), 'Its changes will appear here.'),
      );
      return;
    }
    const label = selection.kind === 'area' ? `Staging area · ${selection.area}` : selection.path;
    const tag = selection.kind === 'worktree' ? h('span', { class: 'tag amber' }, 'unstaged') : h('span', { class: 'tag green' }, 'staged');
    replace(this.#diffHead, h('span', { class: 'pane-title diff-path' }, label), tag);
    try {
      const result = await this.#app.call('diff', selection);
      if (token !== this.#diffToken) return;
      replace(this.#diffBody, renderDiff(result));
    } catch (error) {
      if (token !== this.#diffToken) return;
      replace(this.#diffBody, h('div', { class: 'diff-note' }, error.message));
    }
  }

  #unstagedSection(files) {
    const stageAll = button('Stage all', {
      small: true,
      disabled: files.filter((file) => !file.conflicted).length === 0,
      onClick: () => this.#stage(files.filter((file) => !file.nested && !file.conflicted).map((file) => file.path)),
    });
    const body = h('div', { class: 'pane-body' });
    if (files.length === 0) {
      body.append(h('div', { class: 'empty-state' }, icon('check'), h('strong', {}, 'Working tree clean'), 'There is nothing new to stage.'));
    } else {
      for (const file of files) {
        const key = selectionKey({ kind: 'worktree', path: file.path });
        body.append(
          h(
            'div',
            {
              class: `file-row${key === selectionKey(this.#selection) ? ' active' : ''}`,
              dataset: { key },
              onClick: () => (file.conflicted ? this.#app.resolveConflict(file.path) : this.#select({ kind: 'worktree', path: file.path })),
              onDblclick: () => !file.nested && !file.conflicted && this.#stage([file.path]),
              title: file.conflicted ? 'Conflict: click to resolve' : undefined,
            },
            unstagedChip(file),
            fileLabel(file.path),
            file.conflicted ? h('span', { class: 'tag red' }, 'conflict') : null,
            ...(file.areas ?? []).slice(0, 2).map((area) => h('span', { class: 'tag' }, area)),
            h(
              'span',
              { class: 'row-actions' },
              file.nested
                ? null
                : file.conflicted
                  ? button('Resolve…', { small: true, kind: 'primary', onClick: (event) => (event.stopPropagation(), this.#app.resolveConflict(file.path)) })
                  : button('Stage', { small: true, onClick: (event) => (event.stopPropagation(), this.#stage([file.path])) }),
            ),
          ),
        );
      }
    }
    return h(
      'section',
      { class: 'changes-section' },
      h('div', { class: 'pane-head' }, h('span', { class: 'pane-title' }, 'Changes', h('span', { class: 'badge' }, files.length)), stageAll),
      body,
    );
  }

  #stagedSection(state) {
    const isolated = state.staging.mode === 'isolated';
    const body = h('div', { class: 'pane-body' });
    let total = 0;
    if (isolated) {
      for (const area of state.staging.areas.filter((entry) => entry.files.length || entry.error)) {
        total += area.files.length;
        body.append(
          h(
            'div',
            { class: 'group-head' },
            h('span', {}, area.name),
            h('span', { class: 'muted' }, plural(area.files.length, 'file')),
            h('span', { class: 'spacer' }),
            button('Unstage all', { small: true, kind: 'ghost', onClick: () => this.#unstage({ area: area.name }) }),
          ),
        );
        if (area.error) body.append(h('div', { class: 'diff-note' }, area.error));
        for (const file of area.files) {
          const key = selectionKey({ kind: 'area', area: area.name });
          body.append(
            h(
              'div',
              {
                class: `file-row${key === selectionKey(this.#selection) ? ' active' : ''}`,
                dataset: { key },
                onClick: () => this.#select({ kind: 'area', area: area.name }),
              },
              chip(statusLetter(file.status), file.status),
              fileLabel(file.path),
              area.conflicts.includes(file.path) ? h('span', { class: 'tag amber' }, 'also changed') : null,
              h(
                'span',
                { class: 'row-actions' },
                button('Unstage', {
                  small: true,
                  onClick: (event) => (event.stopPropagation(), this.#unstage({ area: area.name, paths: [file.path] })),
                }),
              ),
            ),
          );
        }
      }
    } else {
      const byPath = new Map((state.staging.components ?? []).flatMap((component) => component.paths.map((file) => [file, component.label])));
      total = state.staging.files.length;
      for (const file of state.staging.files) {
        const key = selectionKey({ kind: 'staged', path: file.path });
        body.append(
          h(
            'div',
            {
              class: `file-row${key === selectionKey(this.#selection) ? ' active' : ''}`,
              dataset: { key },
              onClick: () => this.#select({ kind: 'staged', path: file.path }),
              onDblclick: () => this.#unstage({ paths: [file.path] }),
            },
            chip(statusLetter(file.status), file.status),
            fileLabel(file.path),
            byPath.has(file.path) ? h('span', { class: 'tag accent' }, byPath.get(file.path)) : null,
            h(
              'span',
              { class: 'row-actions' },
              button('Unstage', { small: true, onClick: (event) => (event.stopPropagation(), this.#unstage({ paths: [file.path] })) }),
            ),
          ),
        );
      }
    }
    if (total === 0) {
      body.append(
        h(
          'div',
          { class: 'empty-state' },
          icon('inbox'),
          h('strong', {}, 'Nothing staged'),
          isolated ? 'Stage files to put them in their component’s staging area.' : 'Stage files to include them in the next commit.',
        ),
      );
    }
    const unstageAll =
      !isolated && total
        ? button('Unstage all', { small: true, onClick: () => this.#unstage({ paths: state.staging.files.map((file) => file.path) }) })
        : null;
    return h(
      'section',
      { class: 'changes-section' },
      h(
        'div',
        { class: 'pane-head' },
        h('span', { class: 'pane-title' }, isolated ? 'Staging areas' : 'Staged', h('span', { class: 'badge' }, total)),
        unstageAll,
      ),
      body,
    );
  }

  #targets(state) {
    if (state.staging.mode === 'isolated') {
      return state.staging.areas
        .filter((area) => area.files.length && !area.error)
        .map((area) => ({ id: `area:${area.name}`, label: area.name, scope: area.scope, count: area.files.length, suggestion: area.suggestion?.type ?? null, reason: area.suggestion?.reason, request: { area: area.name } }));
    }
    const components = state.staging.components ?? [];
    const suggestion = state.staging.suggestion;
    if (components.length < 2) {
      return state.staging.files.length
        ? [{ id: 'all', label: 'All staged files', scope: suggestion?.scope ?? null, count: state.staging.files.length, suggestion: suggestion?.type?.type ?? null, reason: suggestion?.type?.reason, request: {} }]
        : [];
    }
    const scopes = Object.fromEntries(state.areas.map((area) => [area.name, area.scope]));
    return components.map((component) => ({
      id: component.name ? `area:${component.name}` : `paths:${component.label}`,
      label: `${component.label} (${plural(component.count, 'file')})`,
      scope: component.name ? scopes[component.name] ?? component.name : null,
      count: component.count,
      suggestion: suggestion?.type?.type ?? null,
      reason: suggestion?.type?.reason,
      request: component.name ? { area: component.name } : { paths: component.paths },
    }));
  }

  #commitBox(state) {
    const targets = this.#targets(state);
    if (!targets.some((target) => target.id === draft.target)) draft.target = targets[0]?.id ?? null;
    const current = () => targets.find((target) => target.id === draft.target) ?? null;
    const types = state.commit.types;
    const max = state.commit.maxHeaderLength;
    if (draft.type && !types.some((entry) => entry.type === draft.type) && !state.commit.allowCustomType) draft.type = null;
    if (!draft.type) draft.type = current()?.suggestion ?? types[0]?.type ?? null;
    const describeType = (type) => types.find((entry) => entry.type === type)?.description ?? 'Custom type';
    const branch = state.repository.branch ?? 'HEAD';

    const typeButton = h('button', { type: 'button', class: 'type-picker', title: 'Kind of change', onClick: () => openTypes() });
    const scopeInput = h('input', {
      type: 'text',
      class: 'scope-input',
      value: draft.scope,
      spellcheck: 'false',
      list: 'commit-scopes',
      onInput: (event) => ((draft.scope = event.target.value), sync()),
    });
    const scopeList = h('datalist', { id: 'commit-scopes' }, [...new Set(state.areas.map((area) => area.scope).filter(Boolean))].map((scope) => h('option', { value: scope })));
    const scopeToggle = h('button', {
      type: 'button',
      class: 'scope-toggle',
      onClick: () => {
        draft.noScope = !draft.noScope;
        sync();
        if (!draft.noScope) scopeInput.focus();
      },
    });
    const summary = h('input', {
      type: 'text',
      class: 'summary-input',
      value: draft.description,
      placeholder: 'What does it do? e.g. add the login form',
      spellcheck: 'true',
      onInput: (event) => ((draft.description = event.target.value), sync()),
      onKeydown: (event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) commit();
      },
    });
    const counter = h('span', { class: 'summary-count' });
    const tips = h('div', { class: 'commit-tips' });
    const preview = h('div', { class: 'commit-preview selectable', title: 'The first line of the commit message' });
    const autoGrow = (area) => {
      area.style.height = 'auto';
      area.style.height = `${Math.min(area.scrollHeight + 2, 180)}px`;
    };
    const body = h('textarea', { class: 'commit-body', placeholder: 'Why was this change needed? What should reviewers know?', rows: 2, onInput: (event) => ((draft.body = event.target.value), autoGrow(event.target), sync()) }, draft.body);
    const footer = h('input', { type: 'text', value: draft.footer, placeholder: 'Refs: #123  ·  Closes: #45', spellcheck: 'false', onInput: (event) => ((draft.footer = event.target.value), sync()) });
    const breaking = h('input', { type: 'checkbox', checked: draft.breaking, onChange: (event) => ((draft.breaking = event.target.checked), sync()) });
    const breakingText = h('input', { type: 'text', value: draft.breakingDescription, placeholder: 'What breaks, and how to migrate', onInput: (event) => ((draft.breakingDescription = event.target.value), sync()) });
    const detailsBody = h(
      'div',
      { class: 'commit-details' },
      h('label', { class: 'field' }, 'Description', body),
      h('label', { class: 'field' }, 'References', footer),
      h('label', { class: 'check breaking-check' }, breaking, h('span', {}, 'Breaking change', h('span', { class: 'muted' }, ' · adds ! and a BREAKING CHANGE note'))),
      breakingText,
    );
    const detailsToggle = h('button', { type: 'button', class: 'details-toggle', onClick: () => ((draft.showDetails = !draft.showDetails), sync()) });
    const commitButton = button('', { kind: 'primary commit-button', onClick: () => commit() });
    const reason = h('div', { class: 'commit-reason' });

    const scopeOf = () => {
      if (draft.noScope) return '';
      return draft.scope.trim() || current()?.scope || '';
    };
    const header = () => `${draft.type ?? ''}${scopeOf() ? `(${scopeOf()})` : ''}${draft.breaking ? '!' : ''}: ${draft.description.trim()}`;
    const countFiles = () => current()?.count ?? 0;

    const openTypes = () =>
      popover(typeButton, (node, close) => {
        const suggestion = current()?.suggestion;
        const pick = (type) => {
          draft.type = type;
          close();
          sync();
          summary.focus();
        };
        const ordered = [...types].sort((a, b) => (b.type === suggestion) - (a.type === suggestion));
        node.classList.add('type-menu');
        node.append(
          h(
            'div',
            { class: 'popover-list' },
            h('div', { class: 'popover-label' }, 'Kind of change'),
            ordered.map((entry) =>
              h(
                'button',
                { type: 'button', class: `popover-item type-item${entry.type === draft.type ? ' active' : ''}`, onClick: () => pick(entry.type) },
                h('code', { class: 'type-code' }, entry.type),
                h('span', { class: 'grow' }, entry.description ?? ''),
                entry.type === suggestion ? h('span', { class: 'tag accent', title: current()?.reason ?? '' }, icon('sparkle'), 'suggested') : null,
                entry.type === draft.type ? icon('check') : null,
              ),
            ),
          ),
          state.commit.allowCustomType
            ? h(
                'div',
                { class: 'popover-foot' },
                h('input', {
                  type: 'text',
                  placeholder: 'Custom type, then Enter',
                  spellcheck: 'false',
                  onKeydown: (event) => {
                    const value = event.target.value.trim();
                    if (event.key === 'Enter' && /^[a-z][a-z0-9-]*$/.test(value)) pick(value);
                  },
                }),
              )
            : null,
        );
      });

    const tipFor = () => {
      const text = draft.description.trim();
      if (!text) return null;
      if (/^[A-Z][a-z]/.test(text)) return { text: 'Start the summary with a lowercase letter.', fix: () => text[0].toLowerCase() + text.slice(1) };
      if (/[.!]$/.test(text)) return { text: 'Leave out the period at the end.', fix: () => text.replace(/[.!]+$/, '') };
      const first = text.split(/\s+/)[0];
      const imperative = { added: 'add', fixed: 'fix', removed: 'remove', updated: 'update', changed: 'change', created: 'create', deleted: 'delete', improved: 'improve', moved: 'move', renamed: 'rename', adds: 'add', fixes: 'fix', removes: 'remove', updates: 'update', changes: 'change' }[first.toLowerCase()];
      if (imperative) return { text: `Write it as a command: “${imperative}”, not “${first}”.`, fix: () => imperative + text.slice(first.length) };
      return null;
    };

    const sync = () => {
      const target = current();
      replace(typeButton, h('code', { class: 'type-code' }, draft.type ?? 'type'), h('span', { class: 'type-desc' }, describeType(draft.type)), target?.suggestion === draft.type ? icon('sparkle') : null, icon('chevron'));
      typeButton.title = `${draft.type}: ${describeType(draft.type)}${target?.suggestion === draft.type && target.reason ? `\nSuggested: ${target.reason}` : ''}`;
      scopeInput.disabled = draft.noScope;
      scopeInput.value = draft.noScope ? '' : draft.scope;
      scopeInput.placeholder = draft.noScope ? 'left out' : target?.scope ?? 'optional';
      scopeInput.title = !draft.noScope && target?.scope ? `Filled in from the files: ${target.scope}. Type to change it.` : '';
      scopeToggle.textContent = draft.noScope ? 'add' : 'none';
      scopeToggle.title = draft.noScope ? 'Add a scope again' : 'Leave the scope out';

      const text = header();
      const length = text.length;
      const left = max - length;
      counter.hidden = !draft.description.trim() || left > 20;
      counter.textContent = left >= 0 ? `${left} left` : `${-left} over`;
      counter.className = `summary-count${left < 0 ? ' over' : left <= 8 ? ' near' : ''}`;

      if (draft.description.trim()) {
        replace(
          preview,
          h('span', { class: 'p-type' }, draft.type),
          scopeOf() ? h('span', { class: 'p-scope' }, `(${scopeOf()})`) : null,
          draft.breaking ? h('span', { class: 'p-bang' }, '!') : null,
          h('span', { class: 'p-sep' }, ': '),
          h('span', { class: 'p-text' }, draft.description.trim()),
          draft.body.trim() || draft.footer.trim() || draft.breaking ? h('span', { class: 'p-more' }, ' + details') : null,
        );
        preview.hidden = false;
      } else {
        preview.hidden = true;
      }

      const tip = tipFor();
      const suggestion = target?.suggestion && target.suggestion !== draft.type ? target.suggestion : null;
      replace(
        tips,
        tip
          ? h('div', { class: 'commit-tip' }, icon('info'), h('span', { class: 'grow' }, tip.text), h('button', { type: 'button', class: 'link-button', onClick: () => ((draft.description = tip.fix()), (summary.value = draft.description), sync(), summary.focus()) }, 'Fix'))
          : null,
        suggestion
          ? h('div', { class: 'commit-tip' }, icon('sparkle'), h('span', { class: 'grow' }, `Looks like ${suggestion}${target.reason ? `: ${target.reason}` : ''}`), h('button', { type: 'button', class: 'link-button', onClick: () => ((draft.type = suggestion), sync()) }, `Use ${suggestion}`))
          : null,
      );

      const filled = [draft.body.trim() && 'description', draft.footer.trim() && 'references', draft.breaking && 'breaking change'].filter(Boolean);
      detailsBody.hidden = !draft.showDetails;
      replace(detailsToggle, icon('chevron', draft.showDetails ? 'open' : ''), draft.showDetails ? 'Hide details' : 'Add details', filled.length && !draft.showDetails ? h('span', { class: 'muted' }, ` · ${filled.join(', ')}`) : h('span', { class: 'muted' }, ' · description, references, breaking change'));
      breakingText.hidden = !draft.breaking;
      if (draft.showDetails) requestAnimationFrame(() => autoGrow(body));

      const files = countFiles();
      const problem = !target
        ? state.staging.mode === 'isolated' ? 'Stage files into a component to commit them.' : 'Stage the files you want to commit first.'
        : !draft.type
          ? 'Choose the kind of change.'
          : !draft.description.trim()
            ? 'Write a short summary of the change.'
            : left < 0
              ? `The first line is ${-left} character${-left === 1 ? '' : 's'} too long (limit ${max}).`
              : null;
      replace(commitButton, h('span', {}, target && files ? `Commit ${plural(files, 'file')} to ${branch}` : `Commit to ${branch}`), problem ? null : h('kbd', {}, '⌘↵'));
      commitButton.disabled = Boolean(problem);
      reason.textContent = problem ?? '';
      reason.hidden = !problem;
    };

    const commit = async () => {
      const target = current();
      if (!target || commitButton.disabled) return;
      const request = {
        type: draft.type,
        description: draft.description.trim(),
        ...target.request,
        ...(draft.noScope ? { noScope: true } : draft.scope.trim() ? { scope: draft.scope.trim() } : {}),
        body: draft.body.trim() || undefined,
        footer: draft.footer.trim() || undefined,
        breaking: draft.breaking || undefined,
        breakingDescription: draft.breaking ? draft.breakingDescription.trim() || undefined : undefined,
      };
      const ok = await this.#app.act(() => this.#app.call('commit', request), 'Committed.');
      if (ok) Object.assign(draft, { scope: '', noScope: false, description: '', body: '', footer: '', breaking: false, breakingDescription: '', type: null, showDetails: false });
    };

    const targetPicker =
      targets.length > 1
        ? h(
            'select',
            { class: 'target-picker', title: 'What to commit', onChange: (event) => ((draft.target = event.target.value), (draft.type = current()?.suggestion ?? draft.type), sync()) },
            targets.map((target) => h('option', { value: target.id, selected: target.id === draft.target }, target.label)),
          )
        : null;

    const box = h(
      'div',
      { class: 'commit-box' },
      h('div', { class: 'commit-head' }, h('span', { class: 'pane-title' }, 'Commit message'), targetPicker),
      h('div', { class: 'commit-line' }, typeButton, h('div', { class: 'scope-wrap', title: 'Scope: the part of the project this change is about' }, h('span', { class: 'scope-label' }, 'scope'), scopeInput, scopeToggle, scopeList)),
      h('div', { class: 'summary-wrap' }, summary, counter),
      tips,
      preview,
      detailsToggle,
      detailsBody,
      commitButton,
      reason,
    );
    if (targets.length === 0) {
      for (const control of box.querySelectorAll('input, select, textarea, .type-picker, .scope-toggle')) control.disabled = true;
    }
    sync();
    return box;
  }

  async #stage(paths) {
    if (paths.length) await this.#app.act(() => this.#app.call('stage', { paths }), 'Staged.');
  }

  async #unstage(request) {
    await this.#app.act(() => this.#app.call('unstage', request), 'Unstaged.');
  }
}
