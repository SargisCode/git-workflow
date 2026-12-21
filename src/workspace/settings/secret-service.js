import { WorkspaceError } from '../core/errors.js';

const unavailable = (reason) =>
  new WorkspaceError('secret-store-unavailable', 'Secret variables cannot be saved because the system’s secure storage is not available.', {
    category: 'security',
    hint: reason ?? 'On Linux, install and unlock a keyring such as GNOME Keyring or KWallet. Secrets are never saved as plain text.',
  });

export class SecretService {
  #db;
  #cipher;

  constructor({ db, cipher }) {
    this.#db = db;
    this.#cipher = cipher;
  }

  async status() {
    try {
      return await this.#cipher.status();
    } catch (error) {
      return { available: false, reason: error.message };
    }
  }

  async seal(values) {
    if (!Object.keys(values).length) return [];
    const status = await this.status();
    if (!status.available) throw unavailable(status.reason);
    return Promise.all(Object.entries(values).map(async ([name, value]) => [name, await this.#cipher.encrypt(value)]));
  }

  save(ownerId, sealed) {
    for (const [name, ciphertext] of sealed) {
      this.#db.run('INSERT INTO secrets (owner_id, name, ciphertext, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(owner_id, name) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at', [ownerId, name, ciphertext, Date.now()]);
    }
  }

  names(ownerId) {
    return new Set(this.#db.all('SELECT name FROM secrets WHERE owner_id = ?', [ownerId]).map((row) => row.name));
  }

  async read(ownerId, name) {
    const row = this.#db.get('SELECT ciphertext FROM secrets WHERE owner_id = ? AND name = ?', [ownerId, name]);
    if (!row) return null;
    const status = await this.status();
    if (!status.available) throw unavailable(status.reason);
    try {
      return await this.#cipher.decrypt(row.ciphertext);
    } catch (cause) {
      throw new WorkspaceError('secret-unreadable', `The secret “${name}” can no longer be read from the secure storage.`, { category: 'security', hint: 'Enter its value again.', cause });
    }
  }

  retain(ownerId, names) {
    for (const name of this.names(ownerId)) if (!names.has(name)) this.#db.run('DELETE FROM secrets WHERE owner_id = ? AND name = ?', [ownerId, name]);
  }

  copy(fromId, toId) {
    for (const row of this.#db.all('SELECT name, ciphertext FROM secrets WHERE owner_id = ?', [fromId])) this.save(toId, [[row.name, row.ciphertext]]);
  }

  forget(ownerId) {
    this.#db.run('DELETE FROM secrets WHERE owner_id = ?', [ownerId]);
  }
}
