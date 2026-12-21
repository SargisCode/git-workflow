import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCipher } from '../../../desktop/secret-cipher.js';
import { vendorFile } from '../../../desktop/vendor.js';
import { WorkspaceBridge } from '../../../desktop/workspace.js';

const storage = (backend = 'gnome_libsecret') => ({
  getSelectedStorageBackend: () => backend,
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (value) => Buffer.from(value).reverse(),
  decryptStringAsync: async (value) => ({ result: Buffer.from(value).reverse().toString() }),
});

describe('secret cipher', () => {
  it('gives back what it encrypted', async () => {
    const cipher = createCipher(storage(), 'darwin');
    const stored = await cipher.encrypt('s3cret');
    expect(stored).not.toContain('s3cret');
    expect(await cipher.decrypt(stored)).toBe('s3cret');
    expect(await cipher.status()).toEqual({ available: true, reason: null });
  });

  it.each(['basic_text', 'unknown'])('refuses the unprotected Linux store %s', async (backend) => {
    expect(await createCipher(storage(backend), 'linux').status()).toMatchObject({ available: false, reason: expect.stringMatching(/keyring/i) });
    expect(await createCipher(storage(backend), 'darwin').status()).toMatchObject({ available: true });
  });
});

describe('vendor files', () => {
  it.each(['/vendor/package.json', '/vendor/../main.js', '/vendor/%2e%2e/main.js', '/vendor/', 'constructor', '__proto__', '/vendor/xterm.mjs/..'])('serves nothing for %s', (pathname) => {
    expect(vendorFile(pathname)).toBeNull();
  });
});

describe('workspace bridge', () => {
  let dir;
  let sent;
  let unlocked;
  let bridge;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'git-workflow-bridge-'));
    sent = [];
    unlocked = true;
    const window = { isDestroyed: () => false, isFocused: () => true, webContents: { send: (channel, message) => sent.push({ channel, message }) } };
    bridge = new WorkspaceBridge({ dataDir: dir, env: process.env, safeStorage: storage(), getWindow: () => window, isUnlocked: () => unlocked, Notification: { isSupported: () => false }, gitOverview: async () => null });
  });

  afterEach(async () => {
    await bridge.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const events = () => sent.filter((entry) => entry.channel === 'git-workflow:workspace-events');
  const settled = () => new Promise((resolve) => setTimeout(resolve, 80));

  it('answers before it has started, and rejects what it does not know', async () => {
    expect(await bridge.handle({ type: 'invoke', operation: 'projects.list' })).toMatchObject({ ok: false, error: { code: 'workspace-unavailable' } });
    await bridge.start();
    for (const request of [null, {}, { type: 'eval', operation: 'projects.list' }]) expect(await bridge.handle(request)).toMatchObject({ ok: false, error: { code: 'invalid-request' } });
    for (const operation of ['nothing.here', 'constructor', '__proto__', null]) expect(await bridge.handle({ type: 'invoke', operation, args: {} })).toMatchObject({ ok: false });
    expect(await bridge.handle({ type: 'invoke', operation: 'projects.list', args: {} })).toEqual({ ok: true, value: [] });
  });

  it('sends events only while unlocked', async () => {
    await bridge.start();
    await settled();
    sent.length = 0;
    unlocked = false;
    bridge.workspace.events.publish('project.registered', { source: { kind: 'project', id: 'a' } });
    await settled();
    expect(sent).toEqual([]);
    unlocked = true;
    bridge.workspace.events.publish('project.registered', { source: { kind: 'project', id: 'b' } });
    bridge.workspace.events.publish('project.registered', { source: { kind: 'project', id: 'c' } });
    await settled();
    expect(events()).toHaveLength(1);
    expect(events()[0].message).toHaveLength(2);
  });

  it('closes at once while idle, so the system can log out', async () => {
    expect(bridge.isIdle).toBe(true);
    await bridge.start();
    expect(bridge.isIdle).toBe(true);
    const { db } = bridge.workspace;
    bridge.shutdownNow();
    expect(() => db.get('SELECT 1')).toThrow();
    expect(await bridge.shutdown()).toBeNull();
  });

  it('asks nothing when nothing runs, and shuts down once', async () => {
    await bridge.start();
    expect(bridge.quitQuestion()).toBeNull();
    expect(bridge.shutdown()).toBe(bridge.shutdown());
  });
});

describe('packaging', () => {
  it('names the files to ship for every runtime dependency', () => {
    const root = new URL('../../../desktop/', import.meta.url);
    const { dependencies } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
    const script = readFileSync(new URL('scripts/stage.mjs', root), 'utf8');
    const listed = script.slice(script.indexOf('const RUNTIME'), script.indexOf('const missing'));
    for (const name of Object.keys(dependencies)) expect(listed).toMatch(new RegExp(`^  '?${name.replaceAll('/', '\\/')}'?:`, 'm'));
  });
});
