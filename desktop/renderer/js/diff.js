import { h } from './dom.js';

export function renderDiff(result, { empty = 'No differences.' } = {}) {
  const text = result?.text ?? '';
  if (!text.trim()) return h('div', { class: 'diff-note' }, empty);
  const root = h('div', { class: 'diff' });
  let oldLine = 0;
  let newLine = 0;
  let inHeader = false;
  const rows = [];
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ')) {
      inHeader = true;
      const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      rows.push(h('div', { class: 'diff-file' }, match ? (match[1] === match[2] ? match[2] : `${match[1]} → ${match[2]}`) : line));
      continue;
    }
    if (inHeader && !line.startsWith('@@')) {
      if (/^(Binary files|new file mode|deleted file mode|similarity index|rename from|rename to|old mode|new mode)/.test(line)) {
        rows.push(h('div', { class: 'diff-note' }, line));
      }
      continue;
    }
    const hunk = /^@@+ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@+(.*)$/.exec(line);
    if (hunk) {
      inHeader = false;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push(row('hunk', '', '', '', line));
      continue;
    }
    if (line.startsWith('\\')) {
      rows.push(h('div', { class: 'diff-note' }, line.slice(2)));
    } else if (line.startsWith('+')) {
      rows.push(row('add', '', newLine++, '+', line.slice(1)));
    } else if (line.startsWith('-')) {
      rows.push(row('del', oldLine++, '', '−', line.slice(1)));
    } else {
      rows.push(row('ctx', oldLine++, newLine++, '', line.slice(1)));
    }
  }
  root.append(...rows);
  if (result.truncated) root.append(h('div', { class: 'diff-note' }, 'The diff is too large and was cut off here.'));
  return root;
}

function row(kind, oldNumber, newNumber, sign, code) {
  return h(
    'div',
    { class: `diff-line ${kind}` },
    h('span', { class: 'ln' }, oldNumber),
    h('span', { class: 'ln' }, newNumber),
    h('span', { class: 'sign' }, sign),
    h('span', { class: 'code' }, code),
  );
}
