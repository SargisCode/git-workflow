import { validationError } from './errors.js';

class Mismatch extends Error {
  constructor(path, message) {
    super(`${path || 'value'} ${message}`);
  }
}

const fail = (path, message) => {
  throw new Mismatch(path, message);
};

const schema = (check, extra = {}) => ({ check, ...extra });

export const t = {
  any: () => schema((value) => value),
  string: ({ min = 0, max = 4096, pattern = null, label = 'has an unexpected format' } = {}) =>
    schema((value, path) => {
      if (typeof value !== 'string') fail(path, 'must be text');
      if (value.length < min) fail(path, min === 1 ? 'must not be empty' : `must have at least ${min} characters`);
      if (value.length > max) fail(path, `must have at most ${max} characters`);
      if (value.includes('\0')) fail(path, 'must not contain null characters');
      if (pattern && !pattern.test(value)) fail(path, label);
      return value;
    }),
  id: () => t.string({ min: 1, max: 200, pattern: /^[\w.:/@-]+$/, label: 'is not a valid identifier' }),
  number: ({ min = -Infinity, max = Infinity, integer = false } = {}) =>
    schema((value, path) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a number');
      if (integer && !Number.isInteger(value)) fail(path, 'must be a whole number');
      if (value < min || value > max) fail(path, `must be between ${min} and ${max}`);
      return value;
    }),
  integer: (options = {}) => t.number({ ...options, integer: true }),
  boolean: () => schema((value, path) => (typeof value === 'boolean' ? value : fail(path, 'must be true or false'))),
  oneOf: (values) => schema((value, path) => (values.includes(value) ? value : fail(path, `must be one of ${values.join(', ')}`)), { values }),
  array: (item, { min = 0, max = 1000 } = {}) =>
    schema((value, path) => {
      if (!Array.isArray(value)) fail(path, 'must be a list');
      if (value.length < min) fail(path, `must have at least ${min} entries`);
      if (value.length > max) fail(path, `must have at most ${max} entries`);
      return value.map((entry, index) => item.check(entry, `${path}[${index}]`));
    }),
  record: (item, { max = 500 } = {}) =>
    schema((value, path) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'must be an object');
      const entries = Object.entries(value);
      if (entries.length > max) fail(path, `must have at most ${max} entries`);
      return Object.fromEntries(entries.map(([key, entry]) => [key, item.check(entry, `${path}.${key}`)]));
    }),
  object: (shape, { loose = false } = {}) =>
    schema(
      (value, path) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'must be an object');
        const result = loose ? { ...value } : {};
        if (!loose) {
          for (const key of Object.keys(value)) if (!Object.hasOwn(shape, key)) fail(path ? `${path}.${key}` : key, 'is not expected');
        }
        for (const [key, entry] of Object.entries(shape)) {
          const checked = entry.check(value[key], path ? `${path}.${key}` : key);
          if (checked !== undefined) result[key] = checked;
        }
        return result;
      },
      { shape },
    ),
  optional: (inner, fallback = undefined) => schema((value, path) => (value === undefined ? structuredClone(fallback) : inner.check(value, path))),
  nullable: (inner) => schema((value, path) => (value === null || value === undefined ? null : inner.check(value, path))),
};

export function validate(type, value, label = 'The request') {
  try {
    return type.check(value, '');
  } catch (error) {
    if (error instanceof Mismatch) throw validationError(`${label} is not valid: ${error.message}.`, [error.message]);
    throw error;
  }
}
