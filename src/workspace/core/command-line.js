import { validationError } from './errors.js';

const SAFE = /^[\w@%+=:,./-]+$/;

export const quoteArgument = (value) => (value !== '' && SAFE.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`);

export const displayCommand = (executable, args = []) => [executable, ...args].map(quoteArgument).join(' ');

export function splitCommandLine(line) {
  const words = [];
  let word = '';
  let started = false;
  let quote = null;
  const push = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
    } else if (char === '\\' && index + 1 < line.length && (quote === null || '"\\$`'.includes(line[index + 1]))) {
      index += 1;
      word += line[index];
      started = true;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      push();
    } else if ('|&;<>'.includes(char)) {
      throw validationError(`“${char}” needs a shell. Commands run directly, without one.`, [], { hint: 'Quote the character, use several commands, or choose a shell such as “/bin/sh” with the argument “-c”.' });
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) throw validationError('A quote in the command is not closed.');
  push();
  return words;
}
