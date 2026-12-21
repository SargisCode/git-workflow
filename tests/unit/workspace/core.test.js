import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { displayCommand, splitCommandLine } from '../../../src/workspace/core/command-line.js';
import { Database } from '../../../src/workspace/core/database.js';
import { EventBus } from '../../../src/workspace/core/events.js';
import { MIGRATIONS } from '../../../src/workspace/core/migrations.js';
import { MASK, Redactor } from '../../../src/workspace/core/redact.js';
import { t, validate } from '../../../src/workspace/core/schema.js';
import { Confirmations } from '../../../src/workspace/ipc/confirmations.js';
import { OperationRouter } from '../../../src/workspace/ipc/router.js';

describe('schemas', () => {
  const type = t.object({ name: t.string({ min: 1, max: 5 }), count: t.optional(t.integer({ min: 0 }), 3), tags: t.optional(t.array(t.string()), []) });

  it('accepts valid input and fills defaults', () => {
    expect(validate(type, { name: 'a' })).toEqual({ name: 'a', count: 3, tags: [] });
  });

  it.each([[null], [[]], [{}], [{ name: '' }], [{ name: 'toolong' }], [{ name: 'a', count: 1.5 }], [{ name: 'a', count: -1 }], [{ name: 'a', extra: 1 }], [{ name: 'a\0' }], [{ name: 'a', tags: [1] }]])('rejects %j', (value) => {
    expect(() => validate(type, value)).toThrow(/is not valid/);
  });

  it('does not share defaults between requests', () => {
    validate(type, { name: 'a' }).tags.push('x');
    expect(validate(type, { name: 'a' }).tags).toEqual([]);
  });
});

describe('command lines', () => {
  it('splits words, quotes and escapes without a shell', () => {
    expect(splitCommandLine(`node -e "console.log(\\"hi\\")" 'a b' c\\ d ""`)).toEqual(['node', '-e', 'console.log("hi")', 'a b', 'c d', '']);
  });

  it.each(['a | b', 'a && b', 'a > b', 'a; b'])('refuses the shell syntax in %s', (line) => {
    expect(() => splitCommandLine(line)).toThrow(/needs a shell/);
  });

  it('refuses an unclosed quote', () => {
    expect(() => splitCommandLine('a "b')).toThrow(/not closed/);
  });

  it('displays a command that splits back into the same words', () => {
    const words = ['run', "it's", 'a b', '$HOME', ''];
    expect(splitCommandLine(displayCommand('x', words))).toEqual(['x', ...words]);
  });
});

describe('redaction', () => {
  it('replaces secrets and URL passwords', () => {
    expect(new Redactor(['hunter2']).redact('pw hunter2 postgres://me:pa55@db/x')).toBe(`pw ${MASK} postgres://me:${MASK}@db/x`);
  });

  it('holds back text that may be the start of a secret', () => {
    expect(new Redactor(['hunter2']).heldBack('value hunt')).toBe(4);
    expect(new Redactor(['hunter2']).heldBack('value ok')).toBe(0);
  });

  it('ignores values too short to be a secret', () => {
    expect(new Redactor(['1']).redact('port 3001')).toBe('port 3001');
  });
});

describe('events', () => {
  it('delivers by pattern, with a timestamp and source, and survives a failing listener', () => {
    const onError = vi.fn();
    const bus = new EventBus({ onError });
    const seen = [];
    bus.subscribe('process.*', () => {
      throw new Error('boom');
    });
    const stop = bus.subscribe('process.*', (event) => seen.push(event));
    bus.subscribe('docker.connected', (event) => seen.push(event));
    bus.publish('process.started', { source: { kind: 'execution', id: '1' }, payload: { a: 1 } });
    bus.publish('docker.disconnected');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'process.started', source: { kind: 'execution', id: '1' }, payload: { a: 1 } });
    expect(seen[0].at).toBeGreaterThan(0);
    expect(onError).toHaveBeenCalledOnce();
    stop();
    bus.publish('process.started');
    expect(seen).toHaveLength(1);
  });
});

describe('database', () => {
  const inFolder = (task) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'git-workflow-db-'));
    try {
      return task(path.join(dir, 'workspace.db'), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const next = { version: 2, name: 'test', sql: "ALTER TABLE projects ADD COLUMN extra TEXT NOT NULL DEFAULT 'x'" };
  const row = { id: 'p', name: 'P', path: '/p', created_at: 1, updated_at: 1 };

  it('migrates existing data and keeps a backup', () =>
    inFolder((file, dir) => {
      const first = new Database({ file });
      first.insert('projects', row);
      first.close();
      const second = new Database({ file, migrations: [...MIGRATIONS, next] });
      expect(second.version).toBe(2);
      expect(second.get('SELECT extra FROM projects')).toMatchObject({ extra: 'x' });
      second.close();
      expect(readdirSync(dir).some((name) => name.endsWith('.backup'))).toBe(true);
    }));

  it('rolls a failed migration back', () =>
    inFolder((file) => {
      new Database({ file }).close();
      expect(() => new Database({ file, migrations: [...MIGRATIONS, { version: 2, sql: 'CREATE TABLE a (x TEXT); BROKEN' }] })).toThrow();
      const db = new Database({ file });
      expect(db.version).toBe(1);
      expect(db.all("SELECT name FROM sqlite_master WHERE name = 'a'")).toEqual([]);
      db.close();
    }));

  it('refuses data from a newer version', () =>
    inFolder((file) => {
      new Database({ file, migrations: [...MIGRATIONS, next] }).close();
      expect(() => new Database({ file })).toThrow(/newer version/);
    }));

  it('enforces foreign keys', () => {
    const db = new Database({ file: ':memory:' });
    expect(() => db.insert('compose_projects', { id: 'c', project_id: 'missing', compose_file_path: 'x', created_at: 1, updated_at: 1 })).toThrow(/FOREIGN KEY/);
    db.close();
  });
});

describe('confirmed operations', () => {
  const build = () => {
    const handler = vi.fn(() => true);
    const router = new OperationRouter({ operations: { remove: { request: t.object({ id: t.id() }), response: t.boolean(), describe: () => ({ title: 'Sure?', consequences: [] }), handler } } });
    return { handler, router };
  };

  it('refuses without a token, with one for other arguments, and when reused', async () => {
    const { handler, router } = build();
    await expect(router.invoke('remove', { id: 'a' })).rejects.toThrow(/confirmed first/);
    const other = await router.prepare('remove', { id: 'b' });
    await expect(router.invoke('remove', { id: 'a' }, other.token)).rejects.toThrow(/confirmed first/);
    const { token } = await router.prepare('remove', { id: 'a' });
    await expect(router.invoke('remove', { id: 'a' }, token)).resolves.toBe(true);
    await expect(router.invoke('remove', { id: 'a' }, token)).rejects.toThrow(/confirmed first/);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('expires tokens', () => {
    let now = 0;
    const confirmations = new Confirmations({ now: () => now });
    const token = confirmations.issue('x', {});
    now = 10 * 60_000;
    expect(() => confirmations.redeem('x', {}, token)).toThrow(/confirmed first/);
  });

  it('refuses unknown operations, including inherited names', async () => {
    const { router } = build();
    for (const name of ['nope', 'constructor', '__proto__', 5]) await expect(router.invoke(name, {})).rejects.toThrow(/Unknown workspace operation/);
  });
});
