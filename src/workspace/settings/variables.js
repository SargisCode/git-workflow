import { validationError } from '../core/errors.js';
import { hasCredentials, isSensitiveName, MASK } from '../core/redact.js';
import { t } from '../core/schema.js';

const NAME = /^[A-Za-z_][A-Za-z0-9_.()-]*$/;

export const variablesSchema = t.array(
  t.object({ name: t.string({ min: 1, max: 300, pattern: NAME, label: 'is not a valid variable name' }), value: t.optional(t.nullable(t.string({ max: 65_536 })), null), secret: t.optional(t.boolean(), false) }),
  { max: 300 },
);

export class VariableStore {
  #secrets;

  constructor({ secrets }) {
    this.#secrets = secrets;
  }

  async prepare(ownerId, variables) {
    const seen = new Set();
    const fresh = {};
    const existing = this.#secrets.names(ownerId);
    const stored = variables.map(({ name, value, secret }) => {
      if (seen.has(name)) throw validationError(`The variable “${name}” is defined twice.`);
      seen.add(name);
      if (!secret) return { name, value: value ?? '', secret: false };
      if (value !== null) fresh[name] = value;
      else if (!existing.has(name)) throw validationError(`Enter a value for the secret “${name}”.`);
      return { name, secret: true };
    });
    const sealed = await this.#secrets.seal(fresh);
    return {
      stored,
      commit: () => {
        this.#secrets.save(ownerId, sealed);
        this.#secrets.retain(ownerId, new Set(stored.filter((entry) => entry.secret).map((entry) => entry.name)));
      },
    };
  }

  present(variables) {
    return variables.map((entry) => {
      if (entry.secret) return { name: entry.name, value: MASK, secret: true, masked: true };
      const masked = isSensitiveName(entry.name) || hasCredentials(entry.value);
      return { name: entry.name, value: masked ? MASK : entry.value, secret: false, masked };
    });
  }

  async reveal(ownerId, variables, name) {
    const entry = variables.find((item) => item.name === name);
    if (!entry) throw validationError(`There is no variable “${name}”.`);
    return entry.secret ? this.#secrets.read(ownerId, name) : entry.value;
  }

  async resolve(ownerId, variables) {
    const values = {};
    const secretNames = new Set();
    for (const entry of variables) {
      values[entry.name] = entry.secret ? await this.#secrets.read(ownerId, entry.name) : entry.value;
      if (entry.secret) secretNames.add(entry.name);
    }
    return { values, secretNames };
  }

  merge(incoming, current) {
    const known = new Map(current.map((entry) => [entry.name, entry]));
    return incoming.map((entry) => {
      const previous = known.get(entry.name);
      if (entry.secret || entry.value !== null) return entry;
      if (previous && !previous.secret) return { ...entry, value: previous.value };
      throw validationError(`Enter a value for “${entry.name}”.`);
    });
  }
}
