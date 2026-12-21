import { readFileSync, statSync } from 'node:fs';
import { processError } from '../core/errors.js';

const MAX_SIZE = 1024 * 1024;
const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=(.*)$/;
const ESCAPES = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\', $: '$' };

function closingQuote(text, quote) {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\\' && quote === '"') index += 1;
    else if (text[index] === quote) return index;
  }
  return -1;
}

export function parseDotenv(text) {
  const variables = {};
  const problems = [];
  const warnings = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const number = index + 1;
    if (/^\s*(#.*)?$/.test(lines[index])) continue;
    const match = ASSIGNMENT.exec(lines[index]);
    if (!match) {
      problems.push(`Line ${number}: expected NAME=value.`);
      continue;
    }
    const name = match[1];
    let raw = match[2].trim();
    const quote = /^["'`]/.exec(raw)?.[0];
    let value;
    if (quote) {
      raw = raw.slice(1);
      let end = closingQuote(raw, quote);
      while (end === -1 && index + 1 < lines.length) {
        index += 1;
        raw += `\n${lines[index]}`;
        end = closingQuote(raw, quote);
      }
      if (end === -1) {
        problems.push(`Line ${number}: the quote opened for ${name} is never closed.`);
        continue;
      }
      if (!/^\s*(#.*)?$/.test(raw.slice(end + 1))) {
        problems.push(`Line ${number}: unexpected text after the closing quote of ${name}.`);
        continue;
      }
      value = raw.slice(0, end);
      if (quote === '"') value = value.replace(/\\([nrt"\\$])/g, (_, char) => ESCAPES[char]);
    } else {
      value = raw.startsWith('#') ? '' : raw.replace(/\s+#.*$/, '');
    }
    if (quote !== "'" && /\$\(/.test(value)) warnings.push(`Line ${number}: ${name} contains “$(…)”. Commands in environment files are not run; the text is used as written.`);
    else if (quote !== "'" && /\$\{?[A-Za-z_]/.test(value)) warnings.push(`Line ${number}: ${name} refers to another variable. References are not expanded; the text is used as written.`);
    if (Object.hasOwn(variables, name)) warnings.push(`Line ${number}: ${name} is defined more than once. The last value is used.`);
    variables[name] = value;
  }
  return { variables, problems, warnings };
}

export function readDotenv(file) {
  let text;
  try {
    const info = statSync(file);
    if (!info.isFile()) throw new Error('It is not a file.');
    if (info.size > MAX_SIZE) throw new Error('It is larger than 1 MB.');
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw processError('environment-file-unreadable', `The environment file could not be read: ${file}`, { diagnostics: error.message, recovery: ['Choose another environment file in the configuration.'] });
  }
  return parseDotenv(text);
}
