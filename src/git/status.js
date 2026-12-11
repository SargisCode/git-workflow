export function splitNul(buffer) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0) {
      parts.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buffer.length) parts.push(buffer.subarray(start));
  return parts;
}

const toPath = (raw) => ({ raw: Buffer.from(raw), text: raw.toString('utf8') });

function afterFields(record, count) {
  let index = 0;
  for (let seen = 0; seen < count; seen += 1) {
    index = record.indexOf(0x20, index);
    if (index === -1) return null;
    index += 1;
  }
  return record.subarray(index);
}

export function parseStatusV2(buffer) {
  const records = splitNul(buffer);
  const entries = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.length === 0) continue;
    const type = String.fromCharCode(record[0]);
    const header = record.subarray(0, Math.min(record.length, 64)).toString('latin1').split(' ');

    if (type === '1') {
      const pathBytes = afterFields(record, 8);
      entries.push({
        kind: 'changed',
        x: header[1][0],
        y: header[1][1],
        submodule: header[2],
        path: toPath(pathBytes),
      });
    } else if (type === '2') {
      const pathBytes = afterFields(record, 9);
      const original = records[i + 1] ?? Buffer.alloc(0);
      i += 1;
      entries.push({
        kind: 'renamed',
        x: header[1][0],
        y: header[1][1],
        submodule: header[2],
        path: toPath(pathBytes),
        originalPath: toPath(original),
      });
    } else if (type === 'u') {
      const pathBytes = afterFields(record, 10);
      entries.push({
        kind: 'unmerged',
        x: header[1][0],
        y: header[1][1],
        submodule: header[2],
        path: toPath(pathBytes),
      });
    } else if (type === '?') {
      entries.push({
        kind: 'untracked',
        x: '?',
        y: '?',
        submodule: 'N...',
        path: toPath(record.subarray(2)),
      });
    } else if (type === '!') {
      entries.push({
        kind: 'ignored',
        x: '!',
        y: '!',
        submodule: 'N...',
        path: toPath(record.subarray(2)),
      });
    }
  }
  return entries;
}

export function isStageable(entry) {
  if (entry.kind === 'untracked') return true;
  if (entry.kind !== 'changed' && entry.kind !== 'renamed') return false;
  if (entry.y === '.') return false;
  if (entry.submodule.startsWith('S') && entry.submodule[1] !== 'C' && entry.y === 'M')
    return false;
  return true;
}

export function isStaged(entry) {
  return (entry.kind === 'changed' || entry.kind === 'renamed') && entry.x !== '.';
}

export function describeChange(entry) {
  if (entry.kind === 'untracked') return 'new';
  switch (entry.y) {
    case 'M':
      return entry.submodule.startsWith('S') ? 'submodule' : 'modified';
    case 'D':
      return 'deleted';
    case 'T':
      return 'type changed';
    case 'A':
      return 'added';
    case 'R':
      return 'renamed';
    default:
      return 'changed';
  }
}

export function parseNameStatus(buffer) {
  const fields = splitNul(buffer);
  const result = [];
  for (let i = 0; i < fields.length; i += 1) {
    const status = fields[i].toString('latin1');
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      result.push({
        status: code,
        score: Number(status.slice(1)) || 0,
        originalPath: toPath(fields[i + 1]),
        path: toPath(fields[i + 2]),
      });
      i += 2;
    } else {
      result.push({ status: code, path: toPath(fields[i + 1]) });
      i += 1;
    }
  }
  return result;
}
