import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WorkspaceError } from './errors.js';
import { MIGRATIONS } from './migrations.js';

const MEMORY = ':memory:';

export class Database {
  #db;
  #statements = new Map();

  constructor({ file, migrations = MIGRATIONS }) {
    if (file !== MEMORY) mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.file = file;
    this.#db = new DatabaseSync(file, { timeout: 5000 });
    try {
      this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      if (file !== MEMORY) chmodSync(file, 0o600);
      this.#migrate(migrations);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  get version() {
    return this.#db.prepare('PRAGMA user_version').get().user_version;
  }

  run(sql, params = []) {
    return this.#prepare(sql).run(...params);
  }

  get(sql, params = []) {
    return this.#prepare(sql).get(...params) ?? null;
  }

  all(sql, params = []) {
    return this.#prepare(sql).all(...params);
  }

  insert(table, row) {
    const keys = Object.keys(row);
    return this.run(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, Object.values(row));
  }

  update(table, id, row) {
    const keys = Object.keys(row);
    return this.run(`UPDATE ${table} SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`, [...Object.values(row), id]);
  }

  transaction(task) {
    if (this.#db.isTransaction) return task();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = task();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.#statements.clear();
    if (this.#db.isOpen) this.#db.close();
  }

  #prepare(sql) {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #migrate(migrations) {
    const current = this.version;
    const latest = migrations.at(-1)?.version ?? 0;
    if (current > latest) {
      throw new WorkspaceError('database-newer', 'The workspace data was written by a newer version of Prism.', { category: 'storage', hint: 'Update Prism to open it. Git features keep working.', recoverable: false });
    }
    const pending = migrations.filter((entry) => entry.version > current);
    if (!pending.length) return;
    if (current > 0 && this.file !== MEMORY) this.#db.prepare('VACUUM INTO ?').run(`${this.file}.v${current}-${Date.now()}.backup`);
    for (const migration of pending) {
      this.transaction(() => {
        this.#db.exec(migration.sql);
        this.#db.exec(`PRAGMA user_version = ${Number(migration.version)}`);
      });
    }
  }
}

export const json = (value, fallback) => {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};
