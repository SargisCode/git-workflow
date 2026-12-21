import { json } from '../core/database.js';
import { SEVERITIES } from '../core/events.js';
import { LogBuffer } from '../run/log-store.js';

const KEEP = 1000;
const PRUNE_EVERY = 100;

export class ActivityService {
  #db;
  #count = 0;
  log = new LogBuffer({ limit: 2000 });

  constructor({ db, events }) {
    this.#db = db;
    events.subscribe('*', (event) => this.#record(event));
  }

  list({ limit = 100, severity = null } = {}) {
    const rows = severity ? this.#db.all('SELECT * FROM activity WHERE severity = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', [severity, limit]) : this.#db.all('SELECT * FROM activity ORDER BY created_at DESC, rowid DESC LIMIT ?', [limit]);
    return rows.map((row) => ({ id: row.id, type: row.type, severity: row.severity, message: row.message, source: json(row.source, {}), at: row.created_at }));
  }

  clear() {
    this.#db.run('DELETE FROM activity');
    return true;
  }

  #record(event) {
    if (!event.message) return;
    this.log.push([{ at: event.at, stream: 'system', severity: SEVERITIES.includes(event.severity) && event.severity !== 'success' ? event.severity : 'info', text: `${event.type}  ${event.message}` }]);
    if (event.severity === 'debug') return;
    this.#db.insert('activity', { id: event.id, type: event.type, severity: event.severity, message: event.message, source: JSON.stringify({ ...event.source, projectId: event.payload.projectId ?? null, executionId: event.payload.executionId ?? null }), created_at: event.at });
    this.#count += 1;
    if (this.#count % PRUNE_EVERY === 0) this.#db.run('DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY created_at DESC, rowid DESC LIMIT ?)', [KEEP]);
  }
}
