const SENSITIVE_NAME = /(pass(word|wd|phrase)?|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|auth|cookie|session[_-]?key|signing|dsn|encryption)/i;
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):([^\s@/]+)@/gi;
const MIN_SECRET = 4;

export const MASK = '••••••••';

export const isSensitiveName = (name) => SENSITIVE_NAME.test(name);

export const hasCredentials = (value) => {
  URL_CREDENTIALS.lastIndex = 0;
  return URL_CREDENTIALS.test(String(value));
};

export const maskUrlCredentials = (text) => String(text).replace(URL_CREDENTIALS, `$1:${MASK}@`);

export function sensitiveValues(variables, secretNames = new Set()) {
  return Object.entries(variables)
    .filter(([name, value]) => typeof value === 'string' && value.length >= MIN_SECRET && (secretNames.has(name) || isSensitiveName(name) || hasCredentials(value)))
    .map(([, value]) => value);
}

export class Redactor {
  #values;

  constructor(values = []) {
    this.#values = [...new Set(values)]
      .filter((value) => typeof value === 'string')
      .flatMap((value) => [value, ...value.split(/\r?\n/)])
      .filter((value) => value.length >= MIN_SECRET)
      .sort((a, b) => b.length - a.length);
  }

  redact(text) {
    let result = text;
    for (const value of this.#values) if (result.includes(value)) result = result.replaceAll(value, MASK);
    return maskUrlCredentials(result);
  }

  heldBack(text) {
    let held = 0;
    for (const value of this.#values) {
      for (let size = Math.min(value.length - 1, text.length); size > held; size -= 1) {
        if (text.endsWith(value.slice(0, size))) {
          held = size;
          break;
        }
      }
    }
    return held;
  }

  toJSON() {
    return this.#values;
  }
}
