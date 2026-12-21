import { json } from '../core/database.js';
import { validationError } from '../core/errors.js';
import { t, validate } from '../core/schema.js';
import { SETTINGS } from './definitions.js';

export class SettingsService {
  #db;
  #events;

  constructor({ db, events }) {
    this.#db = db;
    this.#events = events;
  }

  get(category) {
    const definitions = SETTINGS[category];
    if (!definitions) throw validationError(`Unknown settings category “${category}”.`);
    const saved = json(this.#db.get('SELECT value FROM preferences WHERE key = ?', [`settings.${category}`])?.value, {});
    return Object.fromEntries(
      Object.entries(definitions).map(([key, [type, fallback]]) => {
        try {
          return [key, saved[key] === undefined ? structuredClone(fallback) : type.check(saved[key], key)];
        } catch {
          return [key, structuredClone(fallback)];
        }
      }),
    );
  }

  all() {
    return Object.fromEntries(Object.keys(SETTINGS).map((category) => [category, this.get(category)]));
  }

  update(category, changes) {
    const definitions = SETTINGS[category];
    if (!definitions) throw validationError(`Unknown settings category “${category}”.`);
    const type = t.object(Object.fromEntries(Object.entries(definitions).map(([key, [inner]]) => [key, t.optional(inner)])));
    const next = { ...this.get(category), ...validate(type, changes, 'The settings') };
    this.write(`settings.${category}`, next);
    this.#events.publish('settings.updated', { payload: { category } });
    return next;
  }

  reset(category) {
    this.get(category);
    this.#db.run('DELETE FROM preferences WHERE key = ?', [`settings.${category}`]);
    this.#events.publish('settings.updated', { payload: { category } });
    return this.get(category);
  }

  read(key, fallback = null) {
    return json(this.#db.get('SELECT value FROM preferences WHERE key = ?', [key])?.value, fallback);
  }

  write(key, value) {
    this.#db.run('INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [key, JSON.stringify(value), Date.now()]);
  }
}
