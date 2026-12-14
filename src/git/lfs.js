import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../utils/errors.js';

const LIMIT = 1000;

function requirePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.trim().startsWith('-') || /[\0\n\r]/.test(pattern) || pattern.length > 300) throw new UsageError('Enter a file pattern such as *.psd or assets/**.');
  return pattern.trim();
}

export function folderSize(dir) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try {
          bytes += statSync(full).size;
          files += 1;
        } catch {}
      }
    }
  }
  return { bytes, files };
}

export function parseLfsFiles(output) {
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const match = /^([0-9a-f]{10,64}) ([*-]) (.+?)(?: \(([^)]*)\))?$/.exec(line);
      return match ? { oid: match[1], downloaded: match[2] === '*', path: match[3], size: match[4] ?? null } : null;
    })
    .filter(Boolean);
}

export function parseTrackedPatterns(output) {
  return output
    .split('\n')
    .map((line) => /^\s+(.+?) \((.+?)\)$/.exec(line))
    .filter(Boolean)
    .map(([, pattern, source]) => ({ pattern, source: source.replace(/ as excluded$/, ''), excluded: / as excluded$/.test(source) }))
    .filter((entry) => !entry.excluded);
}

export class LfsService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  get #git() {
    return this.#repo.git;
  }

  async #lfs(args, message) {
    const result = await this.#git.run(['lfs', ...args]);
    if (result.code !== 0) {
      const detail = `${result.stderr}\n${result.stdout}`.trim().split('\n').filter(Boolean).pop() ?? `git lfs exited with ${result.code}`;
      throw new UsageError(`${message}: ${detail}`);
    }
    return result.stdout;
  }

  async version() {
    const result = await this.#git.run(['lfs', 'version']);
    if (result.code !== 0 || !/git-lfs\//i.test(result.stdout)) return null;
    return result.stdout.trim().split('\n')[0];
  }

  async #requireInstalled() {
    if (!(await this.version())) throw new UsageError('Git LFS is not installed. Install it from https://git-lfs.com and run “git lfs install” once.');
  }

  async status() {
    const version = await this.version();
    if (!version) return { installed: false, version: null, configured: false, patterns: [], files: [], filesTotal: 0, storage: null };
    const configured = (await this.#git.run(['config', '--get', 'filter.lfs.process'])).code === 0;
    const patterns = parseTrackedPatterns(await this.#lfs(['track'], 'Git LFS could not list the tracked patterns'));
    const files = parseLfsFiles(await this.#lfs(['ls-files', '--long', '--size'], 'Git LFS could not list its files'));
    const commonDir = (await this.#git.output(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    const objects = path.join(commonDir, 'lfs', 'objects');
    return {
      installed: true,
      version,
      configured,
      patterns,
      files: files.slice(0, LIMIT),
      filesTotal: files.length,
      missing: files.filter((file) => !file.downloaded).length,
      storage: existsSync(objects) ? { path: objects, ...folderSize(objects) } : { path: objects, bytes: 0, files: 0 },
    };
  }

  async install() {
    await this.#requireInstalled();
    await this.#lfs(['install', '--local'], 'Git LFS could not be set up for this repository');
  }

  async track({ pattern } = {}) {
    await this.#requireInstalled();
    const value = requirePattern(pattern);
    await this.#lfs(['track', '--', value], 'The pattern could not be tracked');
    return value;
  }

  async untrack({ pattern } = {}) {
    await this.#requireInstalled();
    const value = requirePattern(pattern);
    await this.#lfs(['untrack', '--', value], 'The pattern could not be untracked');
    return value;
  }

  async #remote() {
    const branch = await this.#repo.currentBranch();
    const configured = branch ? await this.#git.run(['config', '--get', `branch.${branch}.remote`]) : { code: 1 };
    if (configured.code === 0 && configured.stdout.trim()) return { remote: configured.stdout.trim(), branch };
    const remotes = (await this.#git.output(['remote'])).split('\n').filter(Boolean);
    if (!remotes.length) throw new UsageError('This repository has no remote to transfer Git LFS files with.');
    return { remote: remotes.includes('origin') ? 'origin' : remotes[0], branch };
  }

  async fetch() {
    await this.#requireInstalled();
    const { remote } = await this.#remote();
    await this.#lfs(['fetch', remote], 'Git LFS could not download the files');
    return remote;
  }

  async pull() {
    await this.#requireInstalled();
    const { remote } = await this.#remote();
    await this.#lfs(['pull', remote], 'Git LFS could not download and check out the files');
    return remote;
  }

  async push() {
    await this.#requireInstalled();
    const { remote, branch } = await this.#remote();
    if (!branch) throw new UsageError('Switch to a branch first: Git LFS pushes the files of the current branch.');
    await this.#lfs(['push', remote, branch], 'Git LFS could not upload the files');
    return remote;
  }
}
