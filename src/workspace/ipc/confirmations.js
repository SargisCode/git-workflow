import { createHash, randomBytes } from 'node:crypto';
import { WorkspaceError } from '../core/errors.js';

const LIFETIME_MS = 5 * 60_000;
const LIMIT = 50;

const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};

const fingerprint = (operation, args) => createHash('sha256').update(`${operation}\0${canonical(args)}`).digest('hex');

export class Confirmations {
  #tokens = new Map();
  #now;

  constructor({ now = Date.now } = {}) {
    this.#now = now;
  }

  issue(operation, args) {
    const token = randomBytes(24).toString('base64url');
    this.#tokens.set(token, { fingerprint: fingerprint(operation, args), expires: this.#now() + LIFETIME_MS });
    while (this.#tokens.size > LIMIT) this.#tokens.delete(this.#tokens.keys().next().value);
    return token;
  }

  redeem(operation, args, token) {
    const entry = this.#tokens.get(token);
    this.#tokens.delete(token);
    if (!entry || entry.expires < this.#now() || entry.fingerprint !== fingerprint(operation, args)) {
      throw new WorkspaceError('confirmation-required', 'This action must be confirmed first.', { category: 'security', recovery: ['Review what it does, then confirm it.'] });
    }
  }

  clear() {
    this.#tokens.clear();
  }
}
