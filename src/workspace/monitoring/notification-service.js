import { json } from '../core/database.js';

const KEEP = 300;
const RANK = { debug: 0, success: 1, info: 1, warning: 2, error: 3 };
const TITLES = {
  'process.started': 'Process started',
  'process.failed': 'Process failed',
  'process.unhealthy': 'Health check failed',
  'process.startup-timeout': 'Not ready in time',
  'port.conflict': 'Port conflict',
  'docker.disconnected': 'Docker disconnected',
  'container.failed': 'Container failed',
  'container.unhealthy': 'Container unhealthy',
  'environment.ready': 'Environment ready',
  'environment.failed': 'Environment did not start',
  'environment.stopped': 'Environment stopped',
};

export class NotificationService {
  #db;
  #events;
  #settings;
  #system;

  constructor({ db, events, settings, system = null }) {
    this.#db = db;
    this.#events = events;
    this.#settings = settings;
    this.#system = system;
    events.subscribe('*', (event) => this.#consider(event));
  }

  list({ limit = 100, unreadOnly = false } = {}) {
    return this.#db.all(`SELECT * FROM notifications ${unreadOnly ? 'WHERE read_at IS NULL' : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`, [limit]).map((row) => this.#toNotification(row));
  }

  unread() {
    return this.#db.get('SELECT COUNT(*) AS count FROM notifications WHERE read_at IS NULL').count;
  }

  markRead(id = null) {
    if (id) this.#db.run('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL', [Date.now(), id]);
    else this.#db.run('UPDATE notifications SET read_at = ? WHERE read_at IS NULL', [Date.now()]);
    this.#changed();
    return { unread: this.unread() };
  }

  dismiss(id = null) {
    if (id) this.#db.run('DELETE FROM notifications WHERE id = ?', [id]);
    else this.#db.run('DELETE FROM notifications');
    this.#changed();
    return { unread: this.unread() };
  }

  #consider(event) {
    const title = TITLES[event.type];
    if (!title) return;
    const preferences = this.#settings.get('notifications');
    const key = event.type === 'container.unhealthy' ? 'container.failed' : event.type;
    if (preferences.events[key] === false || RANK[event.severity] < RANK[preferences.minimumSeverity]) return;
    const reference = { kind: event.source.kind, id: event.source.id, name: event.source.name ?? null, projectId: event.payload.projectId ?? null, executionId: event.payload.executionId ?? null, environmentId: event.payload.environmentId ?? null };
    const row = { id: event.id, type: event.type, severity: event.severity, title, message: event.message ?? '', source_reference: JSON.stringify(reference), created_at: event.at };
    this.#db.insert('notifications', row);
    this.#db.run('DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY created_at DESC, rowid DESC LIMIT ?)', [KEEP]);
    const notification = this.#toNotification(row);
    this.#events.publish('notification.created', { severity: 'debug', payload: { notification, inApp: preferences.inApp } });
    if (preferences.system) this.#system?.(notification);
  }

  #toNotification(row) {
    return { id: row.id, type: row.type, severity: row.severity, title: row.title, message: row.message, source: json(row.source_reference, {}), createdAt: row.created_at, readAt: row.read_at ?? null };
  }

  #changed() {
    this.#events.publish('notification.updated', { severity: 'debug', payload: { unread: this.unread() } });
  }
}
