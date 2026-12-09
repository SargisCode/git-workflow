import { stripVTControlCharacters } from 'node:util';

const MIN_WIDTH = 48;

/** Visible width of a string (ANSI escapes removed; wide CJK/emoji counted as 2). */
export function visibleWidth(text) {
  let width = 0;
  for (const char of stripVTControlCharacters(text)) {
    const code = char.codePointAt(0);
    width +=
      code >= 0x1100 &&
      /\p{Emoji_Presentation}|\p{Script=Han}|\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(
        char,
      )
        ? 2
        : 1;
  }
  return width;
}

/** Hard-wrap a plain line so it fits `width` columns. */
function wrapLine(line, width) {
  if (visibleWidth(line) <= width) return [line];
  const plain = stripVTControlCharacters(line);
  const out = [];
  let current = '';
  for (const word of plain.split(/(\s+)/)) {
    if (visibleWidth(current + word) <= width) {
      current += word;
      continue;
    }
    if (current.trim()) out.push(current.trimEnd());
    current = word.trimStart();
    while (visibleWidth(current) > width) {
      out.push(current.slice(0, width));
      current = current.slice(width);
    }
  }
  if (current.trim()) out.push(current.trimEnd());
  return out.length ? out : [''];
}

/**
 * Render a framed box:
 *
 *   ╭──────────────╮
 *   │    Title     │
 *   ├──────────────┤
 *   │              │
 *   │  content     │
 *   │              │
 *   ╰──────────────╯
 *
 * @param {string} title
 * @param {string[]} lines Content lines (may contain ANSI colors).
 * @param {{ columns?: number }} [options] Terminal width used to cap the box.
 */
export function renderBox(title, lines = [], { columns = process.stdout.columns || 80 } = {}) {
  const maxInner = Math.max(20, Math.min(columns, 100) - 2);
  const padding = 2;
  const longest = Math.max(
    visibleWidth(title) + padding * 2,
    ...lines.map((l) => visibleWidth(l) + padding * 2),
  );
  const inner = Math.min(maxInner, Math.max(MIN_WIDTH - 2, longest));
  const textWidth = inner - padding * 2;

  const horizontal = '─'.repeat(inner);
  const pad = (text) => {
    const width = visibleWidth(text);
    return `│${' '.repeat(padding)}${text}${' '.repeat(Math.max(0, textWidth - width))}${' '.repeat(padding)}│`;
  };
  const center = (text) => {
    const width = visibleWidth(text);
    const left = Math.floor((inner - width) / 2);
    return `│${' '.repeat(Math.max(0, left))}${text}${' '.repeat(Math.max(0, inner - width - left))}│`;
  };

  const body = [];
  for (const line of ['', ...lines, '']) {
    for (const wrapped of visibleWidth(line) > textWidth ? wrapLine(line, textWidth) : [line]) {
      body.push(pad(wrapped));
    }
  }

  const titleLines = wrapLine(title.toUpperCase(), inner - 2);
  return [
    `╭${horizontal}╮`,
    ...titleLines.map(center),
    `├${horizontal}┤`,
    ...body,
    `╰${horizontal}╯`,
  ].join('\n');
}
