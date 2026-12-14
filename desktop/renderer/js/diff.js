import { call } from './api.js';
import { pairChanges, parseDiff } from './diff-model.js';
import { h, replace } from './dom.js';

const PREFS = { layout: 'diffLayout', whitespace: 'diffIgnoreWhitespace' };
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

export function diffPrefs() {
  return {
    layout: localStorage.getItem(PREFS.layout) === 'split' ? 'split' : 'unified',
    ignoreWhitespace: localStorage.getItem(PREFS.whitespace) === 'on',
  };
}

function words(parts, kind) {
  return parts.map((part) => (part.changed ? h('span', { class: `word ${kind}` }, part.text) : part.text));
}

function fileHead(file) {
  const label = file.status === 'renamed' || file.status === 'copied' ? `${file.oldPath} → ${file.newPath}` : file.newPath ?? file.oldPath ?? file.header;
  const badge = {
    added: h('span', { class: 'tag green' }, 'added'),
    deleted: h('span', { class: 'tag red' }, 'deleted'),
    renamed: h('span', { class: 'tag blue' }, file.similarity === null ? 'renamed' : `renamed · ${file.similarity}% similar`),
    copied: h('span', { class: 'tag blue' }, file.similarity === null ? 'copied' : `copied · ${file.similarity}% similar`),
  }[file.status];
  return h('div', { class: 'diff-file' }, h('span', { class: 'diff-file-name' }, label), badge ?? null, file.binary ? h('span', { class: 'tag' }, 'binary') : null);
}

function unifiedRow(kind, oldNumber, newNumber, sign, code) {
  return h('div', { class: `diff-line ${kind}` }, h('span', { class: 'ln' }, oldNumber ?? ''), h('span', { class: 'ln' }, newNumber ?? ''), h('span', { class: 'sign' }, sign), h('span', { class: 'code' }, code));
}

function unifiedHunk(hunk) {
  const rows = [unifiedRow('hunk', '', '', '', hunk.header)];
  const lines = hunk.lines.filter((line) => line.kind !== 'note');
  const paired = new Map();
  for (const pair of pairChanges(lines)) {
    if (pair.words) {
      paired.set(pair.left, words(pair.words.before, 'del'));
      paired.set(pair.right, words(pair.words.after, 'add'));
    }
  }
  for (const line of hunk.lines) {
    if (line.kind === 'note') rows.push(h('div', { class: 'diff-note' }, line.text));
    else if (line.kind === 'add') rows.push(unifiedRow('add', null, line.new, '+', paired.get(line) ?? line.text));
    else if (line.kind === 'del') rows.push(unifiedRow('del', line.old, null, '−', paired.get(line) ?? line.text));
    else rows.push(unifiedRow('ctx', line.old, line.new, '', line.text));
  }
  return rows;
}

function splitCell(line, kind, content) {
  if (!line) return [h('span', { class: 'ln empty' }), h('span', { class: 'code empty' })];
  return [h('span', { class: `ln ${kind}` }, (kind === 'add' ? line.new : line.old) ?? ''), h('span', { class: `code ${kind}` }, content ?? line.text)];
}

function splitHunk(hunk) {
  const rows = [h('div', { class: 'diff-split-row hunk' }, h('span', { class: 'code' }, hunk.header))];
  for (const pair of pairChanges(hunk.lines.filter((line) => line.kind !== 'note'))) {
    const leftKind = pair.kind === 'ctx' ? 'ctx' : 'del';
    const rightKind = pair.kind === 'ctx' ? 'ctx' : 'add';
    rows.push(
      h(
        'div',
        { class: 'diff-split-row' },
        splitCell(pair.left, leftKind, pair.words ? words(pair.words.before, 'del') : null),
        splitCell(pair.right, rightKind, pair.words ? words(pair.words.after, 'add') : null),
      ),
    );
  }
  for (const note of hunk.lines.filter((line) => line.kind === 'note')) rows.push(h('div', { class: 'diff-note' }, note.text));
  return rows;
}

function binaryBlock(file, images) {
  const box = h('div', { class: 'diff-binary' }, h('div', { class: 'diff-note' }, 'Binary file. Its contents are not shown as text.'));
  if (!images) return box;
  const sides = [
    { label: 'Before', rev: images.old, path: file.oldPath },
    { label: 'After', rev: images.new, path: file.newPath },
  ].filter((side) => side.rev && side.path);
  if (!sides.length) return box;
  Promise.all(sides.map((side) => call('diffBlob', { rev: side.rev, path: side.path }).catch(() => null))).then((blobs) => {
    const known = blobs.map((blob, index) => ({ ...sides[index], blob })).filter((side) => side.blob?.exists);
    if (!known.length) return;
    const sizes = known.map((side) => `${side.label.toLowerCase()} ${size(side.blob.size)}`).join(' → ');
    const pictures = known.filter((side) => side.blob.data);
    replace(
      box,
      h('div', { class: 'diff-note' }, `Binary file · ${sizes}`),
      pictures.length
        ? h(
            'div',
            { class: 'diff-images' },
            pictures.map((side) =>
              h('figure', { class: `diff-image ${side.label.toLowerCase()}` }, h('img', { src: `data:${side.blob.mime};base64,${side.blob.data}`, alt: `${side.label}: ${side.path}` }), h('figcaption', {}, side.label)),
            ),
          )
        : null,
    );
  });
  return box;
}

export function renderDiff(result, { empty = 'No differences.', layout = diffPrefs().layout, images = null } = {}) {
  const text = result?.text ?? '';
  if (!text.trim()) return h('div', { class: 'diff-note' }, empty);
  const files = parseDiff(text);
  const root = h('div', { class: `diff ${layout === 'split' ? 'side-by-side' : 'unified'}` });
  if (!files.length) root.append(h('pre', { class: 'diff-raw' }, text));
  for (const file of files) {
    root.append(fileHead(file));
    for (const note of file.notes) root.append(h('div', { class: 'diff-note' }, note));
    if (file.binary) root.append(binaryBlock(file, images));
    else if (!file.hunks.length && file.status === 'renamed') root.append(h('div', { class: 'diff-note' }, 'Moved without changes.'));
    for (const hunk of file.hunks) root.append(...(layout === 'split' ? splitHunk(hunk) : unifiedHunk(hunk)));
  }
  if (result.truncated) root.append(h('div', { class: 'diff-note' }, 'The diff is too large and was cut off here.'));
  return root;
}

export function diffView({ load, empty, images = null, whitespace = true }) {
  const prefs = diffPrefs();
  const body = h('div', { class: 'diff-body' });
  let token = 0;
  let last = null;
  const toggle = (label, active, onClick, title) => h('button', { type: 'button', class: `seg${active ? ' active' : ''}`, title, 'aria-pressed': String(active), onClick }, label);
  const bar = h('div', { class: 'diff-toolbar' });
  const draw = () => {
    replace(
      bar,
      h(
        'div',
        { class: 'segmented', role: 'group', 'aria-label': 'Layout' },
        toggle('Unified', prefs.layout === 'unified', () => setLayout('unified'), 'Show changes in one column'),
        toggle('Side by side', prefs.layout === 'split', () => setLayout('split'), 'Show the old and new version next to each other'),
      ),
      whitespace ? toggle('Ignore whitespace', prefs.ignoreWhitespace, () => setWhitespace(!prefs.ignoreWhitespace), 'Hide changes that only add or remove spaces, tabs or line breaks') : null,
    );
    if (last) replace(body, renderDiff(last, { empty: prefs.ignoreWhitespace ? 'Only whitespace changed.' : empty, layout: prefs.layout, images }));
  };
  const fetch = async () => {
    const mine = ++token;
    try {
      const result = await load({ ignoreWhitespace: whitespace && prefs.ignoreWhitespace });
      if (mine !== token) return;
      last = result;
      draw();
    } catch (error) {
      if (mine === token) replace(body, h('div', { class: 'diff-note' }, error.message));
    }
  };
  const setLayout = (layout) => {
    prefs.layout = layout;
    localStorage.setItem(PREFS.layout, layout);
    draw();
  };
  const setWhitespace = (on) => {
    prefs.ignoreWhitespace = on;
    localStorage.setItem(PREFS.whitespace, on ? 'on' : 'off');
    draw();
    fetch();
  };
  draw();
  fetch();
  return h('div', { class: 'diff-view' }, bar, body);
}
