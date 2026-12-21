import { diffView } from '../diff.js';
import { button, fileLabel, h, icon, replace } from '../dom.js';
import { plural, statusLetter } from '../format.js';
import { confirm, dialog, popover } from '../ui.js';

const draft = { type: null, scope: '', noScope: false, description: '', body: '', footer: '', breaking: false, breakingDescription: '', target: null, showDetails: false, amend: null };

const EMPTY_DRAFT = { scope: '', noScope: false, description: '', body: '', footer: '', breaking: false, breakingDescription: '', type: null, showDetails: false, amend: null };

function parseMessage(message) {
  const [subject = '', ...rest] = message.split('\n');
  const header = /^([a-z][a-z0-9-]*)(?:\(([^)]*)\))?(!)?: (.*)$/i.exec(subject);
  const lines = rest.join('\n').replace(/^\n+/, '').split('\n');
  const footers = [];
  let breakingDescription = '';
  while (lines.length && (/^[A-Za-z-]+: .+/.test(lines.at(-1)) || /^BREAKING CHANGE: /.test(lines.at(-1)) || lines.at(-1) === '')) {
    const line = lines.pop();
    if (line.startsWith('BREAKING CHANGE: ')) breakingDescription = line.slice('BREAKING CHANGE: '.length);
    else if (line) footers.unshift(line);
  }
  return {
    type: header?.[1]?.toLowerCase() ?? null,
    scope: header?.[2] ?? '',
    noScope: Boolean(header) && !header[2],
    description: header ? header[4] : subject,
    body: lines.join('\n').trim(),
    footer: footers.join('\n'),
    breaking: Boolean(header?.[3]) || Boolean(breakingDescription),
    breakingDescription,
  };
}

function chip(letter, title) {
  return h('span', { class: `status-chip ${letter}`, title }, letter);
}

function unstagedChip(file) {
  if (file.conflicted) return chip('X', 'conflict');
  if (file.kind === 'untracked') return chip('U', 'new file');
  return chip(statusLetter(file.change), file.change);
}

const CATEGORIES = [['all', 'All changes', ''], ['conflicts', 'Conflicts', 'red'], ['staged', 'Staged', 'green'], ['unstaged', 'Unstaged', 'accent'], ['untracked', 'Untracked', '']];

function categoryOf(file) {
  if (file.conflicted) return 'conflicts';
  return file.kind === 'untracked' ? 'untracked' : 'unstaged';
}

const changeable = (file) => !file.nested && !file.conflicted;

function targetId(component) {
  return component.name ? `area:${component.name}` : `paths:${component.label}`;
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
  #category = 'all';
  #syncCommit = null;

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
    const files = Object.fromEntries(['conflicts', 'unstaged', 'untracked'].map((category) => [category, unstaged.filter((file) => categoryOf(file) === category)]));
    const counts = { conflicts: files.conflicts.length, unstaged: files.unstaged.length, untracked: files.untracked.length, staged: this.#stagedCount(state) };
    counts.all = counts.conflicts + counts.unstaged + counts.untracked + counts.staged;
    if (!counts[this.#category]) this.#category = 'all';
    const list = h('div', { class: 'pane-body' });
    const right = h('div', { class: 'pane diff-pane changes-right' }, h('div', { class: 'pane-head diff-bar' }, this.#diffHead), this.#diffBody);
    replace(root, h('div', { class: 'changes-layout' }, this.#categories(counts, () => this.render(root)), h('div', { class: 'pane changes-left' }, this.#listHead(unstaged, counts), list), right, this.#commitBox(state)));
    this.#fillList(list, state, files, counts);
    this.#syncCommit?.();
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
      replace(this.#diffHead, h('span', { class: 'pane-title muted' }, 'No file selected'));
      replace(
        this.#diffBody,
        h('div', { class: 'empty-state' }, icon('changes'), h('strong', {}, 'Pick a file to review'), 'Its changes appear here. Tick the box beside a file to stage it.'),
      );
      return;
    }
    const tag = selection.kind === 'worktree' ? h('span', { class: 'tag amber' }, 'unstaged') : h('span', { class: 'tag green' }, 'staged');
    const slash = selection.path ? selection.path.lastIndexOf('/') : -1;
    const label =
      selection.kind === 'area'
        ? h('span', { class: 'pane-title diff-path' }, `Staging area · ${selection.area}`)
        : h('span', { class: 'pane-title diff-path', title: selection.path }, slash >= 0 ? h('span', { class: 'diff-dir' }, selection.path.slice(0, slash + 1)) : null, h('span', { class: 'diff-base' }, selection.path.slice(slash + 1)));
    const tools =
      selection.kind === 'area'
        ? null
        : h(
            'span',
            { class: 'diff-tools' },
            button('History', { small: true, kind: 'ghost', iconName: 'history', title: 'List every commit that changed this file', onClick: () => this.#app.fileHistory.open({ path: selection.path }) }),
            button('Blame', { small: true, kind: 'ghost', iconName: 'eye', title: 'Show who last changed each line of this file', onClick: () => this.#app.blamer.open({ path: selection.path }) }),
          );
    replace(this.#diffHead, label, tag, tools);
    const images = selection.kind === 'staged' ? { old: 'HEAD', new: ':' } : selection.kind === 'worktree' ? { old: ':', new: 'worktree' } : null;
    if (token === this.#diffToken) {
      replace(this.#diffBody, diffView({ load: (options) => this.#app.call('diff', { ...selection, ...options }), images, whitespace: selection.kind !== 'area', pick: this.#picker(selection) }));
    }
  }

  async #secretCheck(request) {
    let result;
    try {
      result = await this.#app.call('scanSecrets', request);
    } catch (error) {
      return confirm({ title: 'Could not check for secrets', description: `${error.message} Commit without checking?`, confirmLabel: 'Commit anyway' });
    }
    if (!result.findings.length) return true;
    const byFile = Map.groupBy(result.findings, (finding) => finding.path);
    const body = h(
      'div',
      { class: 'secret-list' },
      [...byFile].map(([file, findings]) =>
        h(
          'div',
          { class: 'secret-file' },
          h('div', { class: 'secret-path' }, fileLabel(file)),
          findings.map((finding) =>
            h('div', { class: 'secret-row' }, h('span', { class: 'tag red' }, finding.label), finding.line ? h('span', { class: 'muted' }, `line ${finding.line}`) : null, h('code', {}, finding.preview)),
          ),
        ),
      ),
      result.truncated ? h('div', { class: 'muted' }, 'There may be more: only the first findings are listed.') : null,
    );
    const choice = await dialog({
      title: result.findings.length === 1 ? 'This commit may contain a secret' : `This commit may contain ${result.findings.length} secrets`,
      description: 'Anything committed stays in the history, and anyone who can fetch the repository can read it. Remove the secret and unstage it, or use an environment variable or a secrets manager instead. If a real key was already pushed, revoke it.',
      body,
      wide: true,
      actions: [
        { label: 'Commit anyway', kind: 'ghost danger', value: () => 'commit' },
        { label: 'Go back and fix', primary: true, value: () => 'back' },
      ],
    });
    return choice === 'commit';
  }

  #picker(selection) {
    if (selection.kind === 'area') return null;
    const actions = selection.kind === 'staged' ? [{ action: 'unstageLines', label: 'Unstage' }] : [{ action: 'stageLines', label: 'Stage' }, { action: 'discardLines', label: 'Discard', danger: true }];
    const run = async (action, picked, fingerprint) => {
      if (action === 'discardLines') {
        const whole = picked.every((entry) => entry.lines === null);
        const ok = await confirm({
          title: whole ? `Discard ${picked.length === 1 ? 'this hunk' : `${picked.length} hunks`}?` : 'Discard the picked lines?',
          description: `They are removed from ${selection.path} in your working tree. Staged changes are kept. This cannot be undone.`,
          confirmLabel: 'Discard',
          danger: true,
        });
        if (!ok) return false;
      }
      const verb = { stageLines: 'Staged.', unstageLines: 'Unstaged.', discardLines: 'Discarded.' }[action];
      return this.#app.act(() => this.#app.call(action, { path: selection.path, selection: picked, fingerprint }), verb);
    };
    return { actions, run };
  }

  #stagedCount({ staging }) {
    return staging.mode === 'isolated' ? staging.areas.reduce((sum, area) => sum + area.files.length, 0) : staging.files.length;
  }

  #categories(counts, redraw) {
    const shown = CATEGORIES.filter(([id]) => id !== 'conflicts' || counts.conflicts);
    return h('nav', { class: 'pane changes-categories', 'aria-label': 'Kinds of changes' }, h('div', { class: 'pane-head' }, h('span', { class: 'pane-title' }, 'Changes')), h('div', { class: 'pane-body' }, shown.map(([id, label, tone]) => h('button', { type: 'button', class: `category ${id === this.#category ? 'active' : ''}`, 'aria-current': id === this.#category ? 'true' : null, dataset: { category: id }, disabled: id !== 'all' && !counts[id], onClick: () => {
      this.#category = id;
      redraw();
      document.querySelector(`.category[data-category="${id}"]`)?.focus();
    } }, h('span', { class: 'grow' }, label), h('span', { class: `badge ${tone}` }, counts[id])))));
  }

  #listHead(unstaged, counts) {
    const category = this.#category;
    const label = CATEGORIES.find(([id]) => id === category)[1];
    const eligible = unstaged.filter((file) => changeable(file) && (category === 'all' || categoryOf(file) === category));
    const actions = ['staged', 'conflicts'].includes(category) ? null : h('span', { class: 'pane-actions' },
      button('Discard all', { small: true, kind: 'ghost danger', disabled: !eligible.length, title: `Throw away ${plural(eligible.length, 'change')} that ${eligible.length === 1 ? 'is' : 'are'} not staged`, onClick: () => this.#app.git.discard(eligible.map((file) => this.#discardable(file))) }),
      button('Stage all', { small: true, disabled: !eligible.length, onClick: () => this.#stage(eligible.map((file) => file.path)) }));
    return h('div', { class: 'pane-head' }, h('span', { class: 'pane-title' }, label, h('span', { class: 'badge' }, counts[category])), actions);
  }

  #fillList(list, state, files, counts) {
    const wanted = (category) => counts[category] && ['all', category].includes(this.#category);
    if (!counts.all) {
      list.append(h('div', { class: 'empty-state' }, icon('check'), h('strong', {}, 'Working tree clean'), 'There is nothing to stage or commit.'));
      return;
    }
    if (wanted('conflicts')) list.append(this.#section('Conflicts', files.conflicts));
    if (wanted('staged')) list.append(this.#stagedSection(state, counts.staged));
    if (wanted('unstaged')) list.append(this.#section('Unstaged', files.unstaged));
    if (wanted('untracked')) list.append(this.#section('Untracked', files.untracked));
  }

  #section(label, files) {
    return h('section', { class: 'changes-section' }, h('h3', { class: 'group-head' }, h('span', {}, label), h('span', { class: 'muted' }, files.length)), files.map((file) => this.#unstagedRow(file)));
  }

  #unstagedRow(file) {
    const key = selectionKey({ kind: 'worktree', path: file.path });
    return h(
      'div',
      {
        class: `file-row${key === selectionKey(this.#selection) ? ' active' : ''}`,
        dataset: { key },
        onClick: () => (file.conflicted ? this.#app.resolveConflict(file.path) : this.#select({ kind: 'worktree', path: file.path })),
        onDblclick: () => !file.nested && !file.conflicted && this.#stage([file.path]),
        title: file.conflicted ? 'Conflict: click to resolve' : undefined,
      },
      file.nested || file.conflicted
        ? h('span', { class: 'stage-toggle placeholder' })
        : this.#checkbox(false, file.path, () => this.#stage([file.path])),
      unstagedChip(file),
      this.#name(file.path),
      file.conflicted ? h('span', { class: 'tag red' }, 'conflict') : null,
      ...(file.areas ?? []).slice(0, 2).map((area) => h('span', { class: 'tag' }, area)),
      h(
        'span',
        { class: 'row-actions' },
        file.nested
          ? null
          : file.conflicted
            ? button('Resolve…', { small: true, kind: 'primary', onClick: (event) => (event.stopPropagation(), this.#app.resolveConflict(file.path)) })
            : button('', { small: true, kind: 'ghost', iconName: 'trash', title: file.kind === 'untracked' ? 'Move this new file to the Trash' : 'Discard these changes', onClick: (event) => (event.stopPropagation(), this.#app.git.discard([this.#discardable(file)])) }),
      ),
    );
  }

  #checkbox(staged, path, toggle) {
    return h('button', { type: 'button', role: 'checkbox', 'aria-checked': String(staged), 'aria-label': `${path} is staged`, class: `stage-toggle ${staged ? 'on' : ''}`, title: staged ? 'Unstage this file' : 'Stage this file', onClick: (event) => {
      event.stopPropagation();
      void toggle();
    } }, icon('check'));
  }

  #name(path) {
    return h('button', { type: 'button', class: 'link file-open' }, fileLabel(path));
  }

  #discardable(file) {
    return { path: file.path, untracked: file.kind === 'untracked' };
  }

  #stagedSection(state, total) {
    const isolated = state.staging.mode === 'isolated';
    const body = h('div', { class: 'staged-files' });
    if (isolated) {
      for (const area of state.staging.areas.filter((entry) => entry.files.length || entry.error)) {
        body.append(
          h(
            'div',
            { class: 'group-head sub' },
            h('span', {}, area.name),
            h('span', { class: 'muted' }, plural(area.files.length, 'file')),
            h('span', { class: 'commit-mark', dataset: { target: `area:${area.name}` } }),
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
              this.#checkbox(true, file.path, () => this.#unstage({ area: area.name, paths: [file.path] })),
              chip(statusLetter(file.status), file.status),
              this.#name(file.path),
              area.conflicts.includes(file.path) ? h('span', { class: 'tag amber' }, 'also changed') : null,
            ),
          );
        }
      }
    } else {
      const components = state.staging.components ?? [];
      const split = components.length > 1 ? components : [];
      const grouped = new Set(split.flatMap((component) => component.paths));
      for (const component of split) {
        const paths = new Set(component.paths);
        body.append(h('h4', { class: 'group-head sub' }, h('span', {}, component.label), h('span', { class: 'muted' }, plural(component.count, 'file')), h('span', { class: 'commit-mark', dataset: { target: targetId(component) } })), ...state.staging.files.filter((file) => paths.has(file.path)).map((file) => this.#stagedRow(file)));
      }
      body.append(...state.staging.files.filter((file) => !grouped.has(file.path)).map((file) => this.#stagedRow(file)));
    }
    const unstageAll = isolated ? null : button('Unstage all', { small: true, kind: 'ghost', onClick: () => this.#unstage({ paths: state.staging.files.map((file) => file.path) }) });
    return h('section', { class: 'changes-section staged-section' }, h('h3', { class: 'group-head' }, h('span', {}, isolated ? 'Staging areas' : 'Staged'), h('span', { class: 'muted' }, total), h('span', { class: 'spacer' }), unstageAll), body);
  }

  #stagedRow(file) {
    const key = selectionKey({ kind: 'staged', path: file.path });
    return h(
      'div',
      {
        class: `file-row${key === selectionKey(this.#selection) ? ' active' : ''}`,
        dataset: { key },
        onClick: () => this.#select({ kind: 'staged', path: file.path }),
        onDblclick: () => this.#unstage({ paths: [file.path] }),
      },
      this.#checkbox(true, file.path, () => this.#unstage({ paths: [file.path] })),
      chip(statusLetter(file.status), file.status),
      this.#name(file.path),
    );
  }

  #markTargets(target, amending) {
    for (const mark of document.querySelectorAll('.commit-mark')) {
      const included = amending || mark.dataset.target === target?.id;
      mark.classList.toggle('included', included);
      replace(mark, icon(included ? 'check' : 'circle'), included ? 'In this commit' : 'Stays staged');
    }
  }

  #targets(state) {
    if (state.staging.mode === 'isolated') {
      return state.staging.areas
        .filter((area) => area.files.length && !area.error)
        .map((area) => ({ id: `area:${area.name}`, name: area.name, label: `${area.name} (${plural(area.files.length, 'file')})`, scope: area.scope, count: area.files.length, suggestion: area.suggestion?.type ?? null, reason: area.suggestion?.reason, request: { area: area.name } }));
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
      id: targetId(component),
      name: component.label,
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
    const amendNote = h('div', { class: 'amend-note' });
    const excludedNote = h('div', { class: 'excluded-note' });
    const unregistered = !state.repository.registered && state.repository.mode === 'configured';
    const registerNote = unregistered && !draft.amend
      ? h('div', { class: 'banner info' }, icon('info'), h('span', { class: 'grow' }, 'Register this repository before you commit here. Its settings are kept outside the repository.'), button('Register', { small: true, onClick: () => this.#app.act(() => this.#app.call('session.register'), 'Registered.') }))
      : null;
    const canAmend = Boolean(state.repository.head) && state.staging.mode !== 'isolated';
    if (!canAmend) draft.amend = null;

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
                entry.type === suggestion ? h('span', { class: 'tag accent', title: current()?.reason ?? '' }, 'fits the files') : null,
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
      replace(typeButton, h('code', { class: 'type-code' }, draft.type ?? 'type'), icon('chevron'));
      typeButton.title = `${draft.type}: ${describeType(draft.type)}${target?.suggestion === draft.type && target.reason ? `\nChosen from the files: ${target.reason}` : ''}`;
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
          ? h('div', { class: 'commit-tip' }, icon('info'), h('span', { class: 'grow' }, `The files fit ${suggestion}${target.reason ? `: ${target.reason}` : ''}`), h('button', { type: 'button', class: 'link-button', onClick: () => ((draft.type = suggestion), sync()) }, `Use ${suggestion}`))
          : null,
      );

      const filled = [draft.body.trim() && 'description', draft.footer.trim() && 'references', draft.breaking && 'breaking change'].filter(Boolean);
      detailsBody.hidden = !draft.showDetails;
      replace(detailsToggle, icon('chevron', draft.showDetails ? 'open' : ''), draft.showDetails ? 'Hide details' : 'Add details', filled.length && !draft.showDetails ? h('span', { class: 'muted' }, ` · ${filled.join(', ')}`) : h('span', { class: 'muted' }, ' · optional'));
      breakingText.hidden = !draft.breaking;
      if (draft.showDetails) requestAnimationFrame(() => autoGrow(body));

      const files = countFiles();
      const problem = !target && !draft.amend
        ? state.staging.mode === 'isolated' ? 'Stage files into a component to commit them.' : 'Stage the files you want to commit first.'
        : !draft.type
          ? 'Choose the kind of change.'
          : !draft.description.trim()
            ? 'Write a short summary of the change.'
            : left < 0
              ? `The first line is ${-left} character${-left === 1 ? '' : 's'} too long (limit ${max}).`
              : registerNote
                ? 'Register the repository to commit.'
                : null;
      const label = draft.amend
        ? `Amend ${draft.amend.short}${state.staging.files.length ? ` with ${plural(state.staging.files.length, 'staged file')}` : ''}`
        : target && files ? `Commit ${plural(files, 'file')}${targets.length > 1 ? ` of ${target.name}` : ''} to ${branch}` : `Commit to ${branch}`;
      const excluded = targets.filter((entry) => entry.id !== target?.id).reduce((sum, entry) => sum + entry.count, 0);
      excludedNote.hidden = Boolean(draft.amend) || !target || !excluded;
      excludedNote.textContent = excluded ? `${plural(excluded, 'other staged file')} ${excluded === 1 ? 'is' : 'are'} not part of this commit and ${excluded === 1 ? 'stays' : 'stay'} staged.` : '';
      this.#markTargets(target, Boolean(draft.amend));
      replace(commitButton, h('span', {}, label), problem ? null : h('kbd', {}, '⌘↵'));
      commitButton.disabled = Boolean(problem);
      amendNote.hidden = !draft.amend;
      if (draft.amend) amendNote.textContent = draft.amend.pushedTo.length ? `Replaces ${draft.amend.short}, which is already on ${draft.amend.pushedTo.join(', ')}: publishing it needs a force push.` : `Replaces ${draft.amend.short} “${draft.amend.subject}”. It is not pushed yet, so this is safe.`;
      amendNote.classList.toggle('warn', Boolean(draft.amend?.pushedTo.length));
      reason.textContent = problem ?? '';
      reason.hidden = !problem;
    };

    const message = () => {
      const parts = [header()];
      if (draft.body.trim()) parts.push(draft.body.trim());
      const footers = [draft.breaking && draft.breakingDescription.trim() ? `BREAKING CHANGE: ${draft.breakingDescription.trim()}` : null, draft.footer.trim() || null].filter(Boolean);
      if (footers.length) parts.push(footers.join('\n'));
      return parts.join('\n\n');
    };

    const send = async (operation, args) => {
      const result = await this.#app.call(operation, args);
      if (result?.ok !== false) Object.assign(draft, EMPTY_DRAFT);
      return result;
    };

    const commit = async () => {
      if (commitButton.disabled) return;
      if (!(await this.#secretCheck(draft.amend ? {} : current()?.request ?? {}))) return;
      if (!(await this.#app.automation.gate('pre-commit'))) return;
      if (draft.amend) {
        await this.#app.act(() => send('amend', { message: message() }), 'Amended.');
        return;
      }
      const target = current();
      if (!target) return;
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
      await this.#app.act(() => send('commit', request), 'Committed.');
    };

    const toggleAmend = async (on) => {
      if (!on) {
        Object.assign(draft, EMPTY_DRAFT);
        return this.#app.show('changes');
      }
      try {
        const last = await this.#app.call('lastCommit');
        if (!last) return;
        const parsed = parseMessage(last.message);
        Object.assign(draft, { ...EMPTY_DRAFT, ...parsed, type: parsed.type ?? draft.type, showDetails: Boolean(parsed.body || parsed.footer || parsed.breaking), amend: last });
      } catch (error) {
        this.#app.error(error);
      }
      return this.#app.show('changes');
    };
    const amendToggle = canAmend
      ? h('label', { class: 'check amend-check', title: 'Change the message or add staged files to the last commit instead of making a new one' }, h('input', { type: 'checkbox', checked: Boolean(draft.amend), onChange: (event) => toggleAmend(event.target.checked) }), 'Amend last commit')
      : null;
    const undoButton = state.repository.head && !draft.amend ? button('Undo last commit', { small: true, kind: 'ghost', iconName: 'arrowLeft', title: 'Undo the last commit (its changes go back to Staged)', onClick: () => this.#app.git.undoLastCommit() }) : null;

    const templateButton = draft.amend
      ? null
      : button('Template', {
          small: true,
          kind: 'ghost',
          title: 'Fill the commit form from a template',
          onClick: (event) =>
            this.#app.automation.pickTemplate(event.currentTarget, (filled) => {
              if (filled.type && (types.some((entry) => entry.type === filled.type) || state.commit.allowCustomType)) draft.type = filled.type;
              if (filled.scope) Object.assign(draft, { scope: filled.scope, noScope: false });
              if (filled.description) draft.description = filled.description;
              if (filled.body) Object.assign(draft, { body: filled.body, showDetails: true });
              if (filled.footer) Object.assign(draft, { footer: filled.footer, showDetails: true });
              this.#app.show('changes');
            }),
        });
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
      registerNote,
      amendNote,
      excludedNote,
      tips,
      detailsBody,
      h('div', { class: 'commit-line' }, draft.amend ? null : targetPicker, typeButton, h('div', { class: 'scope-wrap', title: 'Scope: the part of the project this change is about' }, h('span', { class: 'scope-label' }, 'scope'), scopeInput, scopeToggle, scopeList), h('div', { class: 'summary-wrap' }, summary, counter), commitButton),
      h('div', { class: 'commit-foot' }, detailsToggle, preview, reason, h('span', { class: 'commit-head-tools' }, templateButton, amendToggle, undoButton)),
    );
    if (targets.length === 0 && !draft.amend) {
      for (const control of box.querySelectorAll('input, select, textarea, .type-picker, .scope-toggle')) if (!control.closest('.commit-head-tools')) control.disabled = true;
    }
    this.#syncCommit = sync;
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
