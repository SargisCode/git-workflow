import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

export const RELEASES = Object.freeze({ owner: 'Smart-Git-Workflow', repo: 'git-workflow-releases' });
export const LATEST_URL = `https://api.github.com/repos/${RELEASES.owner}/${RELEASES.repo}/releases/latest`;
export const RELEASES_PAGE = `https://github.com/${RELEASES.owner}/${RELEASES.repo}/releases/`;
const DOWNLOAD_PREFIX = `${RELEASES_PAGE}download/`;
const CHECKSUMS = 'SHA256SUMS.txt';
const MAX_ASSET = 600 * 1024 * 1024;
const MAX_CHECKSUMS = 64 * 1024;
const MAX_NOTES = 20000;

const SUFFIX = Object.freeze({
  'mac-arm64': 'macos-apple-silicon.dmg',
  'mac-x64': 'macos-intel.dmg',
  windows: 'windows-x64-setup.exe',
  appimage: 'linux-x86_64.AppImage',
  deb: 'linux-amd64.deb',
});

export function parseVersion(text) {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(text ?? '').trim());
  return match ? match.slice(1).map(Number) : null;
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new UsageError(`Not a version number: ${left ? b : a}`);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

export function installKind({ platform, arch, appImage = null, packaged = true }) {
  if (!packaged) return null;
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : arch === 'x64' ? 'mac-x64' : null;
  if (platform === 'win32') return arch === 'x64' ? 'windows' : null;
  if (platform === 'linux') return arch === 'x64' ? (appImage ? 'appimage' : 'deb') : null;
  return null;
}

export function assetName(version, kind) {
  if (!Object.hasOwn(SUFFIX, kind)) throw new UsageError('This system has no installer.');
  return `git-workflow-${version}-${SUFFIX[kind]}`;
}

export function parseChecksums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *]?(\S.*)$/i.exec(line.trim());
    if (match) sums.set(match[2].trim(), match[1].toLowerCase());
  }
  return sums;
}

export function readRelease(release, { current, kind }) {
  if (!release || typeof release !== 'object' || release.draft || release.prerelease) throw new UsageError('GitHub returned no published release.');
  const tag = String(release.tag_name ?? '');
  const version = tag.replace(/^v/, '');
  if (!parseVersion(version)) throw new UsageError(`The latest release has an unexpected tag: ${tag || '(none)'}.`);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const find = (name) => {
    const asset = assets.find((entry) => entry?.name === name);
    if (!asset || asset.browser_download_url !== `${DOWNLOAD_PREFIX}${tag}/${name}`) return null;
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_ASSET) return null;
    return { name, size: asset.size, url: asset.browser_download_url };
  };
  const page = typeof release.html_url === 'string' && release.html_url.startsWith(RELEASES_PAGE) ? release.html_url : `${RELEASES_PAGE}latest`;
  return {
    version,
    newer: compareVersions(version, current) > 0,
    notes: typeof release.body === 'string' ? release.body.slice(0, MAX_NOTES) : '',
    page,
    published: typeof release.published_at === 'string' ? release.published_at : null,
    asset: kind ? find(assetName(version, kind)) : null,
    checksums: find(CHECKSUMS),
  };
}

function apiError(response) {
  if (response.status === 404) return new UsageError('No release of git-workflow has been published yet.');
  if (response.status === 403 || response.status === 429) return new UsageError('GitHub is limiting requests right now.', { hint: 'Try again in an hour.' });
  return new UsageError(`GitHub answered ${response.status} while checking for updates.`);
}

export class UpdateService {
  #fetch;
  #dir;
  #file;
  #now;
  #busy = false;
  current;
  kind;
  latest = null;
  phase = 'idle';
  progress = null;
  error = null;

  constructor({ fetch, version, kind, dir, now = () => Date.now() }) {
    if (!parseVersion(version)) throw new UsageError(`Not a version number: ${version}`);
    this.#fetch = fetch;
    this.#dir = dir;
    this.#file = path.join(dir, 'updates.json');
    this.#now = now;
    this.current = version;
    this.kind = kind;
  }

  get downloads() {
    return path.join(this.#dir, 'updates');
  }

  settings() {
    try {
      const saved = JSON.parse(readFileSync(this.#file, 'utf8'));
      return {
        automatic: saved.automatic !== false,
        skipped: parseVersion(saved.skipped) ? saved.skipped : null,
        lastCheck: Number.isFinite(saved.lastCheck) ? saved.lastCheck : null,
      };
    } catch {
      return { automatic: true, skipped: null, lastCheck: null };
    }
  }

  #save(changes) {
    const next = { ...this.settings(), ...changes };
    mkdirSync(this.#dir, { recursive: true });
    writeFileSync(this.#file, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  setAutomatic(on) {
    this.#save({ automatic: on === true });
    return this.status();
  }

  skip(version) {
    if (!parseVersion(version)) throw new UsageError(`Not a version number: ${version}`);
    this.#save({ skipped: version });
    return this.status();
  }

  status() {
    const settings = this.settings();
    const latest = this.latest;
    return {
      current: this.current,
      kind: this.kind,
      ...settings,
      latest,
      phase: this.phase,
      progress: this.progress,
      error: this.error,
      installable: Boolean(this.kind && latest?.newer && latest.asset && latest.checksums),
    };
  }

  async check() {
    if (this.#busy) return this.status();
    this.phase = 'checking';
    this.error = null;
    try {
      const response = await this.#fetch(LATEST_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'git-workflow', 'X-GitHub-Api-Version': '2022-11-28' },
        redirect: 'error',
      });
      if (!response.ok) throw apiError(response);
      this.latest = readRelease(await response.json(), { current: this.current, kind: this.kind });
      this.#save({ lastCheck: this.#now() });
      this.phase = 'idle';
      return this.status();
    } catch (error) {
      this.phase = 'error';
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async download() {
    const latest = this.latest;
    if (!this.kind) throw new UsageError('This copy of git-workflow cannot install updates.', { hint: 'Updates install only in the packaged app.' });
    if (!latest?.newer) throw new UsageError('No newer version is available.');
    if (!latest.asset || !latest.checksums) throw new UsageError(`Version ${latest.version} has no installer for this system.`, { hint: 'Open the release page to see what it offers.' });
    if (this.#busy) throw new UsageError('An update is already downloading.');
    this.#busy = true;
    this.phase = 'downloading';
    this.error = null;
    this.progress = { received: 0, total: latest.asset.size };
    rmSync(this.downloads, { recursive: true, force: true });
    mkdirSync(this.downloads, { recursive: true });
    const file = path.join(this.downloads, latest.asset.name);
    try {
      const sums = await this.#text(latest.checksums.url);
      const expected = parseChecksums(sums).get(latest.asset.name);
      if (!expected) throw new UsageError(`${CHECKSUMS} has no checksum for ${latest.asset.name}.`);
      const actual = await this.#receive(latest.asset, file);
      if (actual !== expected) throw new UsageError('The downloaded update does not match its published checksum, so it was not installed.', { hint: 'Try again later. If it keeps happening, download the installer from the release page.' });
      this.phase = 'downloaded';
      return file;
    } catch (error) {
      rmSync(file, { force: true });
      this.phase = 'error';
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  async #text(url) {
    const response = await this.#fetch(url, { headers: { 'User-Agent': 'git-workflow' } });
    if (!response.ok) throw new UsageError(`GitHub answered ${response.status} for ${CHECKSUMS}.`);
    const text = await response.text();
    if (text.length > MAX_CHECKSUMS) throw new UsageError(`${CHECKSUMS} is unexpectedly large.`);
    return text;
  }

  async #receive(asset, file) {
    const response = await this.#fetch(asset.url, { headers: { 'User-Agent': 'git-workflow' } });
    if (!response.ok || !response.body) throw new UsageError(`GitHub answered ${response.status} for ${asset.name}.`);
    const hash = createHash('sha256');
    const out = createWriteStream(file, { mode: 0o600 });
    const closed = once(out, 'close');
    let received = 0;
    try {
      for await (const chunk of response.body) {
        const bytes = Buffer.from(chunk);
        received += bytes.length;
        if (received > asset.size) throw new UsageError(`${asset.name} is larger than GitHub said.`);
        hash.update(bytes);
        this.progress = { received, total: asset.size };
        if (!out.write(bytes)) await once(out, 'drain');
      }
    } finally {
      out.end();
      await closed;
    }
    if (received !== asset.size) throw new UsageError(`The download of ${asset.name} stopped early.`, { hint: 'Check the connection and try again.' });
    return hash.digest('hex');
  }
}
