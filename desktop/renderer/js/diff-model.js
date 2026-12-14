const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
const WORD_LIMIT = 60_000;
const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;

export function unquotePath(text) {
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) return text;
  const bytes = [];
  const body = text.slice(1, -1);
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char !== '\\') {
      bytes.push(...new TextEncoder().encode(char));
      continue;
    }
    const next = body[i + 1];
    if (/[0-7]/.test(next ?? '')) {
      const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1))[0];
      bytes.push(parseInt(octal, 8));
      i += octal.length;
    } else {
      bytes.push(ESCAPES[next] ?? next?.charCodeAt(0) ?? 92);
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function sidePath(text, prefix) {
  if (text === '/dev/null') return null;
  const plain = unquotePath(text.replace(/\t$/, ''));
  return plain.startsWith(prefix) ? plain.slice(prefix.length) : plain;
}

function gitLinePaths(rest) {
  if (rest.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*")\s+(.*)$/.exec(rest);
    if (match) return [sidePath(match[1], 'a/'), sidePath(match[2], 'b/')];
  }
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === ' ' && rest.slice(2, half) === rest.slice(half + 3)) {
    return [rest.slice(2, half), rest.slice(half + 3)];
  }
  const split = rest.indexOf(' b/');
  return split > 0 ? [sidePath(rest.slice(0, split), 'a/'), sidePath(rest.slice(split + 1), 'b/')] : [rest, rest];
}

function newFile(header) {
  const [oldPath, newPath] = header.startsWith('diff --git ') ? gitLinePaths(header.slice('diff --git '.length)) : [null, header.replace(/^diff --cc /, '')];
  return { header, oldPath, newPath, status: 'modified', similarity: null, binary: false, combined: header.startsWith('diff --cc '), notes: [], hunks: [] };
}

export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of (text ?? '').replace(/\n$/, '').split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ')) {
      file = newFile(line);
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    const range = /^@@+ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@+(.*)$/.exec(line);
    if (range) {
      oldLine = Number(range[1]);
      newLine = Number(range[2]);
      hunk = { header: line, context: range[3].trim(), lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (line.startsWith('new file mode')) file.status = 'added';
      else if (line.startsWith('deleted file mode')) file.status = 'deleted';
      else if (line.startsWith('rename from ')) ((file.status = 'renamed'), (file.oldPath = unquotePath(line.slice(12))));
      else if (line.startsWith('rename to ')) file.newPath = unquotePath(line.slice(10));
      else if (line.startsWith('copy from ')) ((file.status = 'copied'), (file.oldPath = unquotePath(line.slice(10))));
      else if (line.startsWith('copy to ')) file.newPath = unquotePath(line.slice(8));
      else if (line.startsWith('similarity index ')) file.similarity = Number.parseInt(line.slice(17), 10);
      else if (line.startsWith('--- ')) file.oldPath = sidePath(line.slice(4), 'a/') ?? file.oldPath;
      else if (line.startsWith('+++ ')) file.newPath = sidePath(line.slice(4), 'b/') ?? file.newPath;
      else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true;
      else if (/^(old mode|new mode)/.test(line)) file.notes.push(line);
      if (line.startsWith('--- /dev/null')) file.status = 'added';
      if (line.startsWith('+++ /dev/null')) file.status = 'deleted';
      continue;
    }
    if (line.startsWith('\\')) hunk.lines.push({ kind: 'note', text: line.slice(2) });
    else if (file.combined) hunk.lines.push({ kind: line.slice(0, 2).includes('+') ? 'add' : line.slice(0, 2).includes('-') ? 'del' : 'ctx', old: null, new: null, text: line.slice(2) });
    else if (line.startsWith('+')) hunk.lines.push({ kind: 'add', old: null, new: newLine++, text: line.slice(1) });
    else if (line.startsWith('-')) hunk.lines.push({ kind: 'del', old: oldLine++, new: null, text: line.slice(1) });
    else hunk.lines.push({ kind: 'ctx', old: oldLine++, new: newLine++, text: line.slice(1) });
  }
  for (const entry of files) {
    if (entry.status === 'added') entry.oldPath = null;
    if (entry.status === 'deleted') entry.newPath = null;
  }
  return files;
}

function merge(parts) {
  const out = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (last && last.changed === part.changed) last.text += part.text;
    else out.push({ ...part });
  }
  return out;
}

export function wordDiff(before, after) {
  const a = before.match(TOKEN) ?? [];
  const b = after.match(TOKEN) ?? [];
  if (a.length * b.length > WORD_LIMIT) return null;
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const left = [];
  const right = [];
  let i = 0;
  let j = 0;
  let same = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      left.push({ text: a[i], changed: false });
      right.push({ text: b[j], changed: false });
      same += a[i].trim() ? a[i].length : 0;
      i += 1;
      j += 1;
    } else if (j < b.length && (i >= a.length || table[i][j + 1] >= table[i + 1][j])) {
      right.push({ text: b[j], changed: true });
      j += 1;
    } else {
      left.push({ text: a[i], changed: true });
      i += 1;
    }
  }
  const visible = Math.max(before.trim().length, after.trim().length);
  if (!visible || same / visible < 0.35) return null;
  return { before: merge(left), after: merge(right) };
}

export function pairChanges(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'del') {
      out.push({ left: lines[i].kind === 'add' ? null : lines[i], right: lines[i].kind === 'del' ? null : lines[i], kind: lines[i].kind });
      i += 1;
      continue;
    }
    const dels = [];
    while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++]);
    const adds = [];
    while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++]);
    for (let k = 0; k < Math.max(dels.length, adds.length); k += 1) {
      const left = dels[k] ?? null;
      const right = adds[k] ?? null;
      out.push({ left, right, kind: left && right ? 'change' : left ? 'del' : 'add', words: left && right ? wordDiff(left.text, right.text) : null });
    }
  }
  return out;
}
