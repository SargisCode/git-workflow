import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assetName, compareVersions, installKind, LATEST_URL, parseChecksums, readRelease, UpdateService } from '../../src/app/updates.js';
import { cleanupTemp, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const BASE = 'https://github.com/Smart-Git-Workflow/git-workflow-releases/releases';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function release({ tag = 'v1.2.0', installer = Buffer.from('new app bytes'), kind = 'mac-x64', sums, extra = {} } = {}) {
  const version = tag.replace(/^v/, '');
  const name = assetName(version, kind);
  const checksums = sums ?? `${sha(installer)}  ${name}\n${'0'.repeat(64)}  other.file\n`;
  return {
    json: {
      tag_name: tag,
      draft: false,
      prerelease: false,
      html_url: `${BASE}/tag/${tag}`,
      body: 'Fixes and features.',
      published_at: '2026-12-20T10:00:00Z',
      assets: [
        { name, size: installer.length, browser_download_url: `${BASE}/download/${tag}/${name}` },
        { name: 'SHA256SUMS.txt', size: Buffer.byteLength(checksums), browser_download_url: `${BASE}/download/${tag}/SHA256SUMS.txt` },
      ],
      ...extra,
    },
    files: { [`${BASE}/download/${tag}/${name}`]: installer, [`${BASE}/download/${tag}/SHA256SUMS.txt`]: Buffer.from(checksums) },
  };
}

function fakeFetch({ json, files = {}, status = 200 }) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (url === LATEST_URL) return { ok: status === 200, status, json: async () => json };
    const bytes = files[url];
    if (!bytes) return { ok: false, status: 404, body: null };
    return {
      ok: true,
      status: 200,
      text: async () => bytes.toString('utf8'),
      body: (async function* chunks() {
        for (let index = 0; index < bytes.length; index += 4) yield new Uint8Array(bytes.subarray(index, index + 4));
      })(),
    };
  };
  return { fetch, calls };
}

const service = (fake, { version = '1.0.0', kind = 'mac-x64' } = {}) => new UpdateService({ fetch: fake.fetch, version, kind, dir: tempDir('gw-updates-') });

describe('versions and installers', () => {
  it('compares versions number by number', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('v2.0.0', '2.0.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.0.1')).toBe(-1);
    expect(() => compareVersions('1.0', '1.0.0')).toThrow(/Not a version/);
    expect(() => compareVersions('1.0.0-beta', '1.0.0')).toThrow(/Not a version/);
  });

  it('picks the installer for the system it runs on', () => {
    expect(installKind({ platform: 'darwin', arch: 'arm64' })).toBe('mac-arm64');
    expect(installKind({ platform: 'darwin', arch: 'x64' })).toBe('mac-x64');
    expect(installKind({ platform: 'win32', arch: 'x64' })).toBe('windows');
    expect(installKind({ platform: 'win32', arch: 'arm64' })).toBeNull();
    expect(installKind({ platform: 'linux', arch: 'x64', appImage: '/home/me/git-workflow.AppImage' })).toBe('appimage');
    expect(installKind({ platform: 'linux', arch: 'x64' })).toBe('deb');
    expect(installKind({ platform: 'darwin', arch: 'x64', packaged: false })).toBeNull();
    expect(assetName('1.2.0', 'mac-arm64')).toBe('git-workflow-1.2.0-macos-apple-silicon.dmg');
    expect(assetName('1.2.0', 'windows')).toBe('git-workflow-1.2.0-windows-x64-setup.exe');
    expect(assetName('1.2.0', 'deb')).toBe('git-workflow-1.2.0-linux-amd64.deb');
  });

  it('reads checksum files written by shasum', () => {
    const sums = parseChecksums(`${'a'.repeat(64)}  git-workflow-1.0.0-macos-intel.dmg\n${'B'.repeat(64)} *binary.exe\nnot a line\n`);
    expect(sums.get('git-workflow-1.0.0-macos-intel.dmg')).toBe('a'.repeat(64));
    expect(sums.get('binary.exe')).toBe('b'.repeat(64));
    expect(sums.size).toBe(2);
  });
});

describe('readRelease', () => {
  it('accepts only installers published in the releases repository', () => {
    const { json } = release();
    expect(readRelease(json, { current: '1.0.0', kind: 'mac-x64' })).toMatchObject({ version: '1.2.0', newer: true, asset: { name: 'git-workflow-1.2.0-macos-intel.dmg' }, checksums: { name: 'SHA256SUMS.txt' } });
    const moved = structuredClone(json);
    moved.assets[0].browser_download_url = 'https://evil.example/git-workflow-1.2.0-macos-intel.dmg';
    expect(readRelease(moved, { current: '1.0.0', kind: 'mac-x64' }).asset).toBeNull();
    const otherRepo = structuredClone(json);
    otherRepo.assets[1].browser_download_url = 'https://github.com/someone/else/releases/download/v1.2.0/SHA256SUMS.txt';
    expect(readRelease(otherRepo, { current: '1.0.0', kind: 'mac-x64' }).checksums).toBeNull();
    expect(readRelease({ ...json, html_url: 'https://evil.example/' }, { current: '1.0.0', kind: 'mac-x64' }).page).toBe(`${BASE}/latest`);
  });

  it('refuses drafts, pre-releases and odd tags, and is not newer for the same version', () => {
    const { json } = release();
    expect(() => readRelease({ ...json, draft: true }, { current: '1.0.0', kind: 'mac-x64' })).toThrow(/no published release/);
    expect(() => readRelease({ ...json, prerelease: true }, { current: '1.0.0', kind: 'mac-x64' })).toThrow(/no published release/);
    expect(() => readRelease({ ...json, tag_name: 'nightly' }, { current: '1.0.0', kind: 'mac-x64' })).toThrow(/unexpected tag/);
    expect(readRelease(json, { current: '1.2.0', kind: 'mac-x64' }).newer).toBe(false);
    expect(readRelease(json, { current: '1.0.0', kind: 'windows' }).asset).toBeNull();
  });
});

describe('UpdateService', () => {
  it('checks GitHub without credentials and remembers the settings', async () => {
    const fake = fakeFetch(release());
    const updates = service(fake);
    expect(updates.status()).toMatchObject({ current: '1.0.0', automatic: true, skipped: null, latest: null, installable: false });
    const status = await updates.check();
    expect(status).toMatchObject({ installable: true, latest: { version: '1.2.0', newer: true, notes: 'Fixes and features.' } });
    expect(status.lastCheck).toBeTypeOf('number');
    expect(fake.calls[0].init.redirect).toBe('error');
    expect(fake.calls[0].init.cache).toBe('no-store');
    expect(fake.calls[0].init.headers.Authorization).toBeUndefined();
    expect(updates.setAutomatic(false).automatic).toBe(false);
    expect(updates.skip('1.2.0').skipped).toBe('1.2.0');
    expect(() => updates.skip('latest')).toThrow(/Not a version/);
  });

  it('reports a missing release and rate limits as errors', async () => {
    await expect(service(fakeFetch({ status: 404 })).check()).rejects.toThrow(/No release/);
    const limited = service(fakeFetch({ status: 403 }));
    await expect(limited.check()).rejects.toThrow(/limiting/);
    expect(limited.status()).toMatchObject({ phase: 'error', error: expect.stringMatching(/limiting/) });
  });

  it('downloads the installer and keeps it only when the checksum matches', async () => {
    const installer = Buffer.from('a whole new version of the app');
    const updates = service(fakeFetch(release({ installer })));
    await updates.check();
    const file = await updates.download();
    expect(readFileSync(file)).toEqual(installer);
    expect(path.basename(file)).toBe('git-workflow-1.2.0-macos-intel.dmg');
    expect(updates.status()).toMatchObject({ phase: 'downloaded', progress: { received: installer.length, total: installer.length } });
  });

  it('deletes a download that does not match its checksum', async () => {
    const installer = Buffer.from('tampered bytes');
    const name = assetName('1.2.0', 'mac-x64');
    const updates = service(fakeFetch(release({ installer, sums: `${sha(Buffer.from('original bytes'))}  ${name}\n` })));
    await updates.check();
    await expect(updates.download()).rejects.toThrow(/does not match its published checksum/);
    expect(readdirSync(updates.downloads)).toEqual([]);
    expect(updates.status().phase).toBe('error');
  });

  it('refuses to download without a checksum, without an installer or when nothing is newer', async () => {
    const name = assetName('1.2.0', 'mac-x64');
    const missing = service(fakeFetch(release({ sums: `${'c'.repeat(64)}  something-else.dmg\n` })));
    await missing.check();
    await expect(missing.download()).rejects.toThrow(`has no checksum for ${name}`);
    const windows = service(fakeFetch(release()), { kind: 'windows' });
    await windows.check();
    expect(windows.status().installable).toBe(false);
    await expect(windows.download()).rejects.toThrow(/no installer for this system/);
    const current = service(fakeFetch(release()), { version: '1.2.0' });
    await current.check();
    await expect(current.download()).rejects.toThrow(/No newer version/);
    const source = service(fakeFetch(release()), { kind: null });
    await source.check();
    await expect(source.download()).rejects.toThrow(/cannot install updates/);
  });

  it('retries a download interrupted by the network and keeps it when it then completes', async () => {
    const fake = fakeFetch(release());
    const name = assetName('1.2.0', 'mac-x64');
    let failures = 2;
    const flaky = async (url, init) => {
      const response = await fake.fetch(url, init);
      if (!url.endsWith(name) || failures === 0) return response;
      failures -= 1;
      return {
        ...response,
        body: (async function* broken() {
          yield new Uint8Array([1, 2, 3]);
          throw new TypeError('net::ERR_NETWORK_CHANGED');
        })(),
      };
    };
    const waits = [];
    const updates = new UpdateService({ fetch: flaky, version: '1.0.0', kind: 'mac-x64', dir: tempDir('gw-updates-'), wait: async (ms) => waits.push(ms) });
    await updates.check();
    const file = await updates.download();
    expect(readFileSync(file)).toEqual(Buffer.from('new app bytes'));
    expect(waits).toEqual([2000, 5000]);
    expect(updates.status()).toMatchObject({ phase: 'downloaded', retry: null });
  });

  it('gives up after repeated interruptions without keeping a partial file', async () => {
    const fake = fakeFetch(release());
    const name = assetName('1.2.0', 'mac-x64');
    const broken = async (url, init) => {
      const response = await fake.fetch(url, init);
      if (!url.endsWith(name)) return response;
      return {
        ...response,
        body: (async function* failing() {
          yield new Uint8Array([1]);
          throw new TypeError('net::ERR_NETWORK_CHANGED');
        })(),
      };
    };
    const updates = new UpdateService({ fetch: broken, version: '1.0.0', kind: 'mac-x64', dir: tempDir('gw-updates-'), wait: async () => {} });
    await updates.check();
    await expect(updates.download()).rejects.toThrow(/kept being interrupted \(net::ERR_NETWORK_CHANGED\)/);
    expect(readdirSync(updates.downloads)).toEqual([]);
  });

  it('stops when the download is shorter or longer than GitHub said', async () => {
    const installer = Buffer.from('twelve bytes');
    const short = release({ installer });
    short.json.assets[0].size = installer.length + 5;
    const updates = service(fakeFetch(short));
    await updates.check();
    await expect(updates.download()).rejects.toThrow(/stopped early/);
    const long = release({ installer });
    long.json.assets[0].size = installer.length - 4;
    const again = service(fakeFetch(long));
    await again.check();
    await expect(again.download()).rejects.toThrow(/larger than GitHub said/);
    expect(existsSync(path.join(again.downloads, assetName('1.2.0', 'mac-x64')))).toBe(false);
  });
});
