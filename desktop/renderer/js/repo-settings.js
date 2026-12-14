import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, showError } from './ui.js';

const SCOPES = {
  local: { label: 'This repository', detail: 'Only this repository.' },
  worktree: { label: 'This worktree', detail: 'Only this worktree of the repository.' },
  global: { label: 'All your repositories', detail: 'Every repository of your user account.' },
  system: { label: 'System', detail: 'Every user on this computer. Read only here.' },
};

const NAMES = { gitignore: '.gitignore', gitattributes: '.gitattributes' };

function highlightIgnore(line) {
  if (/^\s*#/.test(line)) return [h('span', { class: 'hl-comment' }, line)];
  if (!line.trim()) return [line];
  const parts = [];
  let rest = line;
  if (rest.startsWith('!')) {
    parts.push(h('span', { class: 'hl-negate' }, '!'));
    rest = rest.slice(1);
  }
  for (const piece of rest.split(/(\*\*|\*|\?|\[[^\]]*\])/)) {
    if (!piece) continue;
    if (/^(\*\*|\*|\?|\[.*\])$/.test(piece)) parts.push(h('span', { class: 'hl-wild' }, piece));
    else if (piece.endsWith('/')) parts.push(piece.slice(0, -1), h('span', { class: 'hl-folder' }, '/'));
    else parts.push(piece);
  }
  return parts;
}

function highlightAttributes(line) {
  if (/^\s*#/.test(line)) return [h('span', { class: 'hl-comment' }, line)];
  const parts = [];
  line.split(/(\s+)/).forEach((token, index) => {
    if (!token || /^\s+$/.test(token) || index === 0) return parts.push(index === 0 ? h('span', { class: 'hl-pattern' }, token) : token);
    if (token.startsWith('-')) parts.push(h('span', { class: 'hl-unset' }, token));
    else if (token.startsWith('!')) parts.push(h('span', { class: 'hl-negate' }, token));
    else if (token.includes('=')) {
      const [name, ...value] = token.split('=');
      parts.push(h('span', { class: 'hl-attr' }, name), '=', h('span', { class: 'hl-value' }, value.join('=')));
    } else parts.push(h('span', { class: 'hl-attr' }, token));
  });
  return parts;
}

export function codeEditor({ text, highlight, label, onChange }) {
  const pre = h('pre', { class: 'code-highlight', 'aria-hidden': 'true' });
  const area = h('textarea', { class: 'code-input', spellcheck: 'false', 'aria-label': label, wrap: 'off' });
  area.value = text;
  const draw = () => {
    replace(pre, ...area.value.split('\n').flatMap((line, index) => [...(index ? ['\n'] : []), ...highlight(line)]), '\n');
    pre.scrollTop = area.scrollTop;
    pre.scrollLeft = area.scrollLeft;
  };
  area.addEventListener('input', () => (draw(), onChange?.(area.value)));
  area.addEventListener('scroll', () => ((pre.scrollTop = area.scrollTop), (pre.scrollLeft = area.scrollLeft)));
  area.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    event.preventDefault();
    area.setRangeText('\t', area.selectionStart, area.selectionEnd, 'end');
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  draw();
  return { node: h('div', { class: 'code-editor' }, pre, area), area, get value() { return area.value; }, set value(next) { area.value = next; draw(); } };
}

function lineChanges(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  const counts = new Map();
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
  let kept = 0;
  for (const line of b) if (counts.get(line)) (counts.set(line, counts.get(line) - 1), kept++);
  return { added: b.length - kept, removed: a.length - kept };
}

export class RepoSettings {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async config() {
    let list;
    let scope = 'all';
    let filter = '';
    const table = h('div', { class: 'config-list' });
    const fileNote = h('div', { class: 'field-note mono' });
    const tabs = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Scope' });
    const search = h('input', { type: 'search', placeholder: 'Filter settings', 'aria-label': 'Filter settings', onInput: (event) => ((filter = event.target.value.toLowerCase()), draw()) });
    const load = async () => {
      try {
        list = await call('configList');
      } catch (error) {
        replace(table, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        return;
      }
      draw();
    };
    const draw = () => {
      if (!list) return;
      const scopes = ['all', 'local', ...(list.worktreeEnabled ? ['worktree'] : []), 'global', 'system'];
      replace(tabs, scopes.map((value) => h('button', { type: 'button', class: value === scope ? 'active' : '', 'aria-pressed': String(value === scope), onClick: () => ((scope = value), draw()) }, value === 'all' ? 'All' : SCOPES[value].label)));
      replace(fileNote, scope === 'all' ? 'Later lines override earlier ones: repository settings win over your own, which win over system settings.' : `${SCOPES[scope].detail} File: ${list.files[scope] ?? 'none'}`);
      const rows = list.entries.filter((entry) => (scope === 'all' || entry.scope === scope) && (!filter || entry.key.toLowerCase().includes(filter) || (entry.value ?? '').toLowerCase().includes(filter)));
      replace(
        table,
        rows.length
          ? rows.map((entry) =>
              h(
                'div',
                { class: 'config-row' },
                h('span', { class: 'config-key mono', title: entry.key }, entry.key),
                h('span', { class: 'config-value mono', title: entry.value ?? '(no value: true)' }, entry.value ?? h('span', { class: 'muted' }, 'true')),
                h('span', { class: `tag ${entry.scope === 'local' ? 'accent' : entry.scope === 'global' ? 'blue' : entry.scope === 'worktree' ? 'violet' : ''}`, title: entry.file ?? entry.origin }, SCOPES[entry.scope]?.label ?? entry.scope),
                h(
                  'span',
                  { class: 'config-actions' },
                  entry.editable ? button('Edit…', { small: true, kind: 'ghost', onClick: () => this.#edit(list, entry).then((changed) => changed && load()) }) : null,
                  entry.editable ? button('Remove…', { small: true, kind: 'ghost danger', onClick: () => this.#remove(list, entry).then((changed) => changed && load()) }) : null,
                ),
              ),
            )
          : h('div', { class: 'field-note' }, icon('info'), 'No settings here.'),
      );
    };
    load();
    await dialog({
      title: 'Git settings',
      description: 'Every setting Git uses here, with where it comes from. Each change asks you to confirm where it is saved.',
      size: 'xl',
      body: [h('div', { class: 'config-toolbar' }, tabs, search, button('Add setting…', { small: true, iconName: 'plus', onClick: () => this.#edit(list, null, scope).then((changed) => changed && load()) })), fileNote, table],
      actions: [{ label: 'Close', value: () => null }],
      initialFocus: null,
    });
  }

  async #edit(list, entry, preferred = 'local') {
    if (!list) return false;
    const scopes = ['local', ...(list.worktreeEnabled ? ['worktree'] : []), 'global'];
    const keyInput = h('input', { type: 'text', value: entry?.key ?? '', list: 'config-common', placeholder: 'section.name', spellcheck: 'false', disabled: Boolean(entry), 'aria-label': 'Setting name' });
    const valueInput = h('input', { type: 'text', value: entry?.value ?? '', spellcheck: 'false', 'aria-label': 'Value' });
    const scopeSelect = h('select', { disabled: Boolean(entry), 'aria-label': 'Save in' }, scopes.map((value) => h('option', { value, selected: value === (entry?.scope ?? (scopes.includes(preferred) ? preferred : 'local')) }, `${SCOPES[value].label} — ${list.files[value]}`)));
    const hint = h('div', { class: 'field-note' });
    const others = h('div', { class: 'field-note' });
    const describe = () => {
      const key = keyInput.value.trim().toLowerCase();
      replace(hint, list.common.find((item) => item.key.toLowerCase() === key)?.detail ?? '');
      const elsewhere = list.entries.filter((item) => item.key.toLowerCase() === key && item !== entry);
      replace(others, elsewhere.length ? [icon('info'), `Also set in: ${elsewhere.map((item) => `${SCOPES[item.scope]?.label ?? item.scope} = ${item.value ?? 'true'}`).join(', ')}`] : '');
    };
    keyInput.addEventListener('input', describe);
    describe();
    const result = await dialog({
      title: entry ? `Edit ${entry.key}` : 'Add a setting',
      description: entry ? `Saved in ${SCOPES[entry.scope].label.toLowerCase()} (${entry.file}).` : 'Choose the scope carefully: “All your repositories” changes every repository of your user account.',
      wide: true,
      body: [
        h('datalist', { id: 'config-common' }, list.common.map((item) => h('option', { value: item.key }, item.detail))),
        h('label', { class: 'field' }, 'Setting', keyInput),
        hint,
        h('label', { class: 'field' }, 'Value', valueInput),
        h('label', { class: 'field' }, 'Save in', scopeSelect),
        others,
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: entry ? 'Save…' : 'Add…', primary: true, disabled: () => !keyInput.value.trim(), value: () => ({ key: keyInput.value.trim(), value: valueInput.value, scope: scopeSelect.value }) },
      ],
    });
    if (!result) return false;
    const multi = entry && list.entries.filter((item) => item.scope === entry.scope && item.key === entry.key).length > 1;
    const ok = await confirm({
      title: `Save ${result.key} in ${SCOPES[result.scope].label.toLowerCase()}?`,
      description: `${result.key} = ${result.value || '(empty)'} is written to ${list.files[result.scope]}.${result.scope === 'global' ? ' This applies to every repository of your user account.' : ''}${multi ? ' Only this value of the setting changes.' : ''}`,
      confirmLabel: 'Save setting',
    });
    if (!ok) return false;
    const args = { scope: result.scope, key: result.key, value: result.value };
    if (!entry) return this.#app.act(() => call('configSet', args), 'Setting saved.');
    return this.#app.act(() => call('configSet', { ...args, previous: multi ? entry.value : null }), 'Setting saved.');
  }

  async #remove(list, entry) {
    const multi = list.entries.filter((item) => item.scope === entry.scope && item.key === entry.key).length > 1;
    const ok = await confirm({
      title: `Remove ${entry.key}?`,
      description: `${multi ? `The value “${entry.value}”` : 'The setting'} is removed from ${entry.file} (${SCOPES[entry.scope].label.toLowerCase()}).${entry.scope === 'global' ? ' This applies to every repository of your user account.' : ''}`,
      confirmLabel: 'Remove setting',
      danger: true,
    });
    if (!ok) return false;
    return this.#app.act(() => call('configUnset', { scope: entry.scope, key: entry.key, value: multi ? entry.value : null }), 'Setting removed.');
  }

  async editFile(kind, draft = null) {
    let file;
    try {
      file = await call('repoFileRead', { kind });
    } catch (error) {
      return showError(error);
    }
    const name = NAMES[kind];
    const initial = draft ?? file.text;
    const side = h('div', { class: 'repo-file-side' });
    const status = h('div', { class: 'repo-file-status' });
    let timer = null;
    let problems = [];
    const refreshStatus = (text) => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (kind === 'gitattributes') {
          problems = validate(text);
          replace(status, problems.length ? problems.map((problem) => h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `Line ${problem.line}: ${problem.message}`))) : h('div', { class: 'field-note' }, icon('check'), 'No problems found.'));
          editorBox.dispatchEvent(new Event('input', { bubbles: true }));
          return;
        }
        try {
          const preview = await call('ignorePreview', { text });
          replace(
            status,
            h('div', { class: 'repo-file-preview' }, h('strong', {}, `${plural(preview.ignoredTotal, 'untracked file or folder', 'untracked files and folders')} ignored`), preview.ignored.length ? h('ul', {}, preview.ignored.map((entry) => h('li', { class: 'mono' }, entry))) : null),
            preview.trackedTotal ? h('div', { class: 'repo-file-preview' }, h('strong', {}, `${plural(preview.trackedTotal, 'tracked file matches', 'tracked files match')} — they stay tracked`), h('div', { class: 'field-note' }, 'Ignore rules do not apply to files Git already tracks. git-workflow never untracks them for you.'), h('ul', {}, preview.tracked.map((entry) => h('li', { class: 'mono' }, entry)))) : null,
          );
        } catch (error) {
          replace(status, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
        }
      }, 250);
    };
    const editor = codeEditor({ text: initial, label: name, highlight: kind === 'gitignore' ? highlightIgnore : highlightAttributes, onChange: refreshStatus });
    const editorBox = editor.node;
    const addLine = (line) => {
      const lines = editor.value.split('\n');
      if (lines.includes(line)) return;
      editor.value = `${editor.value}${editor.value && !editor.value.endsWith('\n') ? '\n' : ''}${line}\n`;
      editor.area.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const pathInput = h('input', { type: 'text', placeholder: 'path/to/file', spellcheck: 'false', 'aria-label': 'Path to check', 'data-enter': 'local' });
    const pathResult = h('div', { class: 'repo-file-check' });
    const check = async () => {
      if (!pathInput.value.trim()) return;
      try {
        const result = await call('checkPath', { path: pathInput.value });
        replace(
          pathResult,
          h('span', { class: `tag ${result.tracked ? 'accent' : ''}` }, result.tracked ? 'tracked' : result.exists ? 'untracked' : 'does not exist'),
          h('span', { class: `tag ${result.ignored ? 'amber' : 'green'}` }, result.ignored ? 'ignored' : 'not ignored'),
          result.rule ? h('div', { class: 'field-note mono' }, `${result.rule.source}:${result.rule.line} ${result.rule.pattern}`) : null,
          result.tracked && result.ignored ? h('div', { class: 'field-note' }, 'Git keeps tracking it: the ignore rule only applies to untracked files.') : null,
          result.attributes.length ? h('div', { class: 'field-note mono' }, result.attributes.map((attribute) => `${attribute.name}=${attribute.value}`).join('  ')) : null,
        );
      } catch (error) {
        replace(pathResult, h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, error.message)));
      }
    };
    pathInput.addEventListener('keydown', (event) => event.key === 'Enter' && (event.preventDefault(), check()));
    replace(
      side,
      h('strong', {}, 'Add a common line'),
      h('div', { class: 'repo-file-suggestions' }, file.suggestions.patterns.map((item) => h('button', { type: 'button', class: 'suggestion', title: item.detail, onClick: () => addLine(item.pattern) }, h('span', { class: 'mono' }, item.pattern), h('span', { class: 'muted' }, item.detail)))),
      file.suggestions.help.length ? [h('strong', {}, 'How patterns work'), h('dl', { class: 'repo-file-help' }, file.suggestions.help.flatMap(([pattern, text]) => [h('dt', { class: 'mono' }, pattern), h('dd', {}, text)]))] : null,
      h('strong', {}, 'Check a file'),
      h('div', { class: 'repo-file-checkrow' }, pathInput, button('Check', { small: true, onClick: check })),
      pathResult,
    );
    refreshStatus(initial);
    const choice = await dialog({
      title: `Edit ${name}`,
      description: `${file.path}${file.exists ? '' : ' (will be created)'}. This file is part of the repository: after saving, the change shows in Changes and is committed like any other file.`,
      size: 'xl',
      body: h('div', { class: 'repo-file' }, h('div', { class: 'repo-file-main' }, editorBox, status), side),
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save…', primary: true, disabled: () => editor.value === file.text || (kind === 'gitattributes' && problems.length > 0), value: () => 'save' },
      ],
    });
    clearTimeout(timer);
    const text = editor.value;
    if (choice !== 'save') {
      if (text === file.text) return;
      const discard = await confirm({ title: `Discard your changes to ${name}?`, description: 'The file on disk stays as it was.', confirmLabel: 'Discard changes', danger: true });
      if (!discard) return this.editFile(kind, text);
      return;
    }
    const { added, removed } = lineChanges(file.text, text);
    const ok = await confirm({ title: `Save ${name}?`, description: `${plural(added, 'line')} added, ${plural(removed, 'line')} removed in ${file.path}. Nothing else changes; tracked files stay tracked.`, confirmLabel: `Save ${name}` });
    if (!ok) return this.editFile(kind, text);
    const saved = await this.#app.act(() => call('repoFileWrite', { kind, text, hash: file.hash }), `${name} saved.`);
    if (!saved) return this.editFile(kind, text);
  }
}

const ATTRIBUTE = /^(-|!)?[A-Za-z0-9_.][A-Za-z0-9_.-]*(=\S+)?$/;
const KNOWN = { eol: ['lf', 'crlf'], text: ['auto'] };

function validate(text) {
  const problems = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('[attr]')) return;
    const [pattern, ...attributes] = line.match(/"(?:\\.|[^"\\])*"|\S+/g) ?? [];
    if (pattern.startsWith('!')) problems.push({ line: index + 1, message: 'Negative patterns (starting with !) are not allowed in .gitattributes.' });
    if (!attributes.length) problems.push({ line: index + 1, message: `“${pattern}” has no attributes after it.` });
    for (const attribute of attributes) {
      if (!ATTRIBUTE.test(attribute)) {
        problems.push({ line: index + 1, message: `“${attribute}” is not a valid attribute.` });
        continue;
      }
      const [name, value] = attribute.replace(/^[-!]/, '').split('=');
      if (value !== undefined && KNOWN[name] && !KNOWN[name].includes(value)) problems.push({ line: index + 1, message: `${name}=${value} is not a value Git understands.` });
    }
  });
  return problems;
}
