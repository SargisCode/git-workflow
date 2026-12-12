const UNITS = [
  ['year', 31536000],
  ['month', 2592000],
  ['week', 604800],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function timeAgo(seconds) {
  const delta = seconds - Date.now() / 1000;
  for (const [unit, size] of UNITS) {
    if (Math.abs(delta) >= size) return relative.format(Math.round(delta / size), unit);
  }
  return 'just now';
}

export function fullDate(seconds) {
  return absolute.format(new Date(seconds * 1000));
}

export function initials(name = '') {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts.at(-1)[0] : '')).toUpperCase();
}

export function colorFor(text = '') {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return `hsl(${hash % 360} 55% 48%)`;
}

export function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

export const STATUS_LETTER = {
  modified: 'M',
  new: 'U',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  'type changed': 'T',
  conflict: 'X',
};

export function statusLetter(text) {
  if (!text) return 'M';
  if (STATUS_LETTER[text]) return STATUS_LETTER[text];
  const first = text[0].toUpperCase();
  return 'MADRCTU'.includes(first) ? first : 'M';
}
