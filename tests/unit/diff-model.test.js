import { describe, expect, it } from 'vitest';
import { pairChanges, parseDiff, unquotePath, wordDiff } from '../../desktop/renderer/js/diff-model.js';

const MODIFIED = `diff --git a/src/app file.js b/src/app file.js
index 1111111..2222222 100644
--- a/src/app file.js
+++ b/src/app file.js
@@ -1,3 +1,3 @@ function start
 const a = 1;
-const total = price * count;
+const total = price * amount;
 done();
\\ No newline at end of file
`;

describe('parseDiff', () => {
  it('reads paths with spaces, line numbers and notes', () => {
    const [file] = parseDiff(MODIFIED);
    expect(file).toMatchObject({ oldPath: 'src/app file.js', newPath: 'src/app file.js', status: 'modified', binary: false });
    expect(file.hunks[0].context).toBe('function start');
    expect(file.hunks[0].lines.map((line) => [line.kind, line.old, line.new])).toEqual([
      ['ctx', 1, 1],
      ['del', 2, null],
      ['add', null, 2],
      ['ctx', 3, 3],
      ['note', undefined, undefined],
    ]);
  });

  it('reads renames with similarity, quoted Unicode paths, binaries, additions and deletions', () => {
    const files = parseDiff(
      [
        'diff --git a/old name.txt b/new name.txt',
        'similarity index 87%',
        'rename from old name.txt',
        'rename to new name.txt',
        'diff --git "a/img/\\303\\261.png" "b/img/\\303\\261.png"',
        'index 1..2 100644',
        'Binary files "a/img/\\303\\261.png" and "b/img/\\303\\261.png" differ',
        'diff --git a/added.txt b/added.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/added.txt',
        '@@ -0,0 +1 @@',
        '+hello',
        'diff --git a/gone.txt b/gone.txt',
        'deleted file mode 100644',
        '--- a/gone.txt',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-bye',
      ].join('\n'),
    );
    expect(files.map((file) => [file.status, file.oldPath, file.newPath, file.similarity, file.binary])).toEqual([
      ['renamed', 'old name.txt', 'new name.txt', 87, false],
      ['modified', 'img/ñ.png', 'img/ñ.png', null, true],
      ['added', null, 'added.txt', null, false],
      ['deleted', 'gone.txt', null, null, false],
    ]);
  });

  it('unquotes C-style escapes', () => {
    expect(unquotePath('"tab\\there \\"q\\" \\303\\251"')).toBe('tab\there "q" é');
    expect(unquotePath('plain')).toBe('plain');
  });
});

describe('wordDiff', () => {
  it('marks only the words that changed', () => {
    const words = wordDiff('const total = price * count;', 'const total = price * amount;');
    expect(words.before.filter((part) => part.changed).map((part) => part.text)).toEqual(['count']);
    expect(words.after.filter((part) => part.changed).map((part) => part.text)).toEqual(['amount']);
    expect(words.before.map((part) => part.text).join('')).toBe('const total = price * count;');
  });

  it('gives up on unrelated or very long lines', () => {
    expect(wordDiff('alpha beta gamma', 'completely different words here')).toBeNull();
    expect(wordDiff('x '.repeat(400), 'y '.repeat(400))).toBeNull();
  });
});

describe('pairChanges', () => {
  it('lines up removed and added lines side by side', () => {
    const [file] = parseDiff(MODIFIED);
    const rows = pairChanges(file.hunks[0].lines.filter((line) => line.kind !== 'note'));
    expect(rows.map((row) => row.kind)).toEqual(['ctx', 'change', 'ctx']);
    expect(rows[1].words.after.find((part) => part.changed).text).toBe('amount');
    const uneven = pairChanges([
      { kind: 'del', old: 1, text: 'a' },
      { kind: 'del', old: 2, text: 'b' },
      { kind: 'add', new: 1, text: 'c' },
    ]);
    expect(uneven.map((row) => [row.kind, row.left?.text ?? null, row.right?.text ?? null])).toEqual([
      ['change', 'a', 'c'],
      ['del', 'b', null],
    ]);
  });
});
