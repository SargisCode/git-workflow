import { call } from './api.js';
import { pairChanges, parseDiff } from './diff-model.js';
import { button, h, replace } from './dom.js';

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

function pickable(node, pick, hunkIndex, lineIndex) {
  if (!pick) return node;
  node.classList.add('pickable');
  if (pick.isPicked(hunkIndex, lineIndex)) node.classList.add('picked');
  node.title = 'Click to pick this line, Shift-click to pick a range';
  node.addEventListener('click', (event) => pick.toggle(hunkIndex, lineIndex, event.shiftKey));
  return node;
}

function hunkHeader(hunk, hunkIndex, pick, split) {
  const actions = pick ? h('span', { class: 'hunk-actions' }, pick.hunkActions(hunkIndex)) : null;
  if (split) return h('div', { class: 'diff-split-row hunk' }, h('span', { class: 'code' }, hunk.header, actions));
  const row = unifiedRow('hunk', '', '', '', hunk.header);
  if (actions) row.lastChild.append(actions);
  return row;
}

function unifiedHunk(hunk, hunkIndex, pick) {
  const rows = [hunkHeader(hunk, hunkIndex, pick, false)];
  const lines = hunk.lines.filter((line) => line.kind !== 'note');
  const paired = new Map();
  for (const pair of pairChanges(lines)) {
    if (pair.words) {
      paired.set(pair.left, words(pair.words.before, 'del'));
      paired.set(pair.right, words(pair.words.after, 'add'));
    }
  }
  hunk.lines.forEach((line, index) => {
    if (line.kind === 'note') rows.push(h('div', { class: 'diff-note' }, line.text));
    else if (line.kind === 'add') rows.push(pickable(unifiedRow('add', null, line.new, '+', paired.get(line) ?? line.text), pick, hunkIndex, index));
    else if (line.kind === 'del') rows.push(pickable(unifiedRow('del', line.old, null, '−', paired.get(line) ?? line.text), pick, hunkIndex, index));
    else rows.push(unifiedRow('ctx', line.old, line.new, '', line.text));
  });
  return rows;
}

function splitCell(line, kind, content, target) {
  if (!line) return [h('span', { class: 'ln empty' }), h('span', { class: 'code empty' })];
  const cells = [h('span', { class: `ln ${kind}` }, (kind === 'add' ? line.new : line.old) ?? ''), h('span', { class: `code ${kind}` }, content ?? line.text)];
  if (target && kind !== 'ctx') {
    const [hunkIndex, pick, hunk] = target;
    const index = hunk.lines.indexOf(line);
    for (const cell of cells) pickable(cell, pick, hunkIndex, index);
  }
  return cells;
}

function splitHunk(hunk, hunkIndex, pick) {
  const target = pick ? [hunkIndex, pick, hunk] : null;
  const rows = [hunkHeader(hunk, hunkIndex, pick, true)];
  for (const pair of pairChanges(hunk.lines.filter((line) => line.kind !== 'note'))) {
    const leftKind = pair.kind === 'ctx' ? 'ctx' : 'del';
    const rightKind = pair.kind === 'ctx' ? 'ctx' : 'add';
    rows.push(
      h(
        'div',
        { class: 'diff-split-row' },
        splitCell(pair.left, leftKind, pair.words ? words(pair.words.before, 'del') : null, target),
        splitCell(pair.right, rightKind, pair.words ? words(pair.words.after, 'add') : null, target),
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

export function renderDiff(result, { empty = 'No differences.', layout = diffPrefs().layout, images = null, pick = null } = {}) {
  const text = result?.text ?? '';
  if (!text.trim()) return h('div', { class: 'diff-note' }, empty);
  const files = parseDiff(text);
  const root = h('div', { class: `diff ${layout === 'split' ? 'side-by-side' : 'unified'}` });
  if (!files.length) root.append(h('pre', { class: 'diff-raw' }, text));
  const picking = files.length === 1 ? pick : null;
  for (const file of files) {
    root.append(fileHead(file));
    for (const note of file.notes) root.append(h('div', { class: 'diff-note' }, note));
    if (file.binary) root.append(binaryBlock(file, images));
    else if (!file.hunks.length && file.status === 'renamed') root.append(h('div', { class: 'diff-note' }, 'Moved without changes.'));
    file.hunks.forEach((hunk, index) => root.append(...(layout === 'split' ? splitHunk(hunk, index, picking) : unifiedHunk(hunk, index, picking))));
  }
  if (result.truncated) root.append(h('div', { class: 'diff-note' }, 'The diff is too large and was cut off here.'));
  return root;
}

function changedLines(result) {
  const [file] = parseDiff(result.text);
  return (file?.hunks ?? []).map((hunk) => hunk.lines.flatMap((line, index) => (line.kind === 'add' || line.kind === 'del' ? [index] : [])));
}

export function diffView({ load, empty, images = null, whitespace = true, pick = null }) {
  const prefs = diffPrefs();
  const body = h('div', { class: 'diff-body' });
  const tray = h('div', { class: 'diff-pick-bar' });
  let token = 0;
  let last = null;
  let changed = [];
  let anchor = null;
  const picked = new Map();
  const count = () => [...picked.values()].reduce((sum, lines) => sum + lines.size, 0);
  const enabled = () => Boolean(pick && last?.partial?.allowed && last.fingerprint);
  const run = async (action, selection) => {
    const fingerprint = last.fingerprint;
    const ok = await pick.run(action, selection, fingerprint);
    if (ok) {
      picked.clear();
      anchor = null;
      fetch();
    }
  };
  const picker = {
    isPicked: (hunk, line) => picked.get(hunk)?.has(line) ?? false,
    toggle: (hunk, line, range) => {
      const lines = picked.get(hunk) ?? new Set();
      if (range && anchor?.hunk === hunk) {
        const [from, to] = [Math.min(anchor.line, line), Math.max(anchor.line, line)];
        for (const index of changed[hunk] ?? []) if (index >= from && index <= to) lines.add(index);
      } else if (lines.has(line)) lines.delete(line);
      else lines.add(line);
      anchor = { hunk, line };
      if (lines.size) picked.set(hunk, lines);
      else picked.delete(hunk);
      draw();
    },
    hunkActions: (hunk) => pick.actions.map((entry) => h('button', { type: 'button', class: `hunk-action${entry.danger ? ' danger' : ''}`, onClick: (event) => (event.stopPropagation(), run(entry.action, [{ hunk, lines: null }])) }, `${entry.label} hunk`)),
  };
  const drawTray = () => {
    if (!pick || !last || !last.text?.trim()) return replace(tray);
    if (!enabled()) return replace(tray, last.partial?.reason ? h('span', { class: 'muted' }, last.partial.reason) : null);
    const total = count();
    if (!total) return replace(tray, h('span', { class: 'muted' }, 'Click changed lines to pick them, or use the buttons on each hunk.'));
    const selection = [...picked.entries()].sort((a, b) => a[0] - b[0]).map(([hunk, lines]) => ({ hunk, lines: [...lines].sort((a, b) => a - b) }));
    replace(
      tray,
      h('strong', {}, total === 1 ? '1 line picked' : `${total} lines picked`),
      pick.actions.map((entry) => button(`${entry.label} lines`, { small: true, kind: entry.danger ? 'ghost danger' : 'primary', onClick: () => run(entry.action, selection) })),
      button('Clear', { small: true, kind: 'ghost', onClick: () => (picked.clear(), (anchor = null), draw()) }),
    );
  };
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
    drawTray();
    if (last) replace(body, renderDiff(last, { empty: prefs.ignoreWhitespace ? 'Only whitespace changed.' : empty, layout: prefs.layout, images, pick: enabled() ? picker : null }));
  };
  const fetch = async () => {
    const mine = ++token;
    try {
      const result = await load({ ignoreWhitespace: whitespace && prefs.ignoreWhitespace });
      if (mine !== token) return;
      last = result;
      picked.clear();
      anchor = null;
      changed = enabled() ? changedLines(result) : [];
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
  return h('div', { class: 'diff-view' }, bar, pick ? tray : null, body);
}
