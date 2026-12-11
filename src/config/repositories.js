import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError } from '../utils/errors.js';
import { ConfigFile } from './config-file.js';
import { parseConfigList } from './format.js';
import { WorkflowHome } from './home.js';

export const MATCH_KINDS = Object.freeze({ path: 3, remote: 2, 'root-commit': 1 });

function realpathOrResolve(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function expandHome(value, env) {
  if (value === '~') return env.HOME || os.homedir();
  if (value.startsWith('~/')) return path.join(env.HOME || os.homedir(), value.slice(2));
  return value;
}

export function normalizeRemote(url) {
  let text = url.trim();
  let host = '';
  let rest;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(.*)$/i.exec(text);
  if (scheme) {
    if (scheme[1].toLowerCase() === 'file') {
      rest = `${scheme[2]}${scheme[3]}`;
    } else {
      host = scheme[2].replace(/^.*@/, '').replace(/:\d*$/, '');
      rest = scheme[3];
    }
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.*)$/.exec(text);
    if (scp && !/^[A-Za-z]$/.test(scp[1])) {
      host = scp[1];
      rest = scp[2];
    } else {
      rest = text;
    }
  }
  rest = rest.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (host) rest = rest.replace(/^\/+/, '');
  text = host ? `${host}/${rest}` : rest;
  return text.toLowerCase();
}

export async function repositoryIdentity(repo) {
  const paths = new Set([repo.commonDir, repo.root]);
  if (path.basename(repo.commonDir) === '.git') paths.add(path.dirname(repo.commonDir));

  const remotes = new Map();
  const listed = await repo.git.run(['config', '-z', '--get-regexp', '^remote\\..*\\.url$']);
  if (listed.code === 0) {
    for (const { key, value } of parseConfigList(listed.stdout)) {
      if (value) remotes.set(key.slice('remote.'.length, -'.url'.length), normalizeRemote(value));
    }
  }

  const roots = await repo.git.run(['rev-list', '--max-parents=0', 'HEAD']);
  const rootCommits = roots.code === 0 ? roots.stdout.split('\n').filter(Boolean) : [];

  return { paths: [...paths], remotes, rootCommits };
}

export function parseMatch(line, env = process.env) {
  const separator = line.indexOf(':');
  const kind = separator === -1 ? '' : line.slice(0, separator).trim().toLowerCase();
  const value = separator === -1 ? '' : line.slice(separator + 1).trim();
  if (!MATCH_KINDS[kind] || value === '') {
    return {
      error: `"${line}": use path:<directory>, remote:<url> or root-commit:<commit id>.`,
    };
  }
  if (kind === 'path') {
    const expanded = expandHome(value, env);
    if (!path.isAbsolute(expanded)) return { error: `"${line}": the path must be absolute (or start with ~/).` };
    return { kind, value: realpathOrResolve(expanded) };
  }
  if (kind === 'root-commit') {
    if (!/^[0-9a-f]{7,64}$/i.test(value)) return { error: `"${line}": expected a commit id (7+ hex digits).` };
    return { kind, value: value.toLowerCase() };
  }
  return { kind, value: normalizeRemote(value) };
}

function matches(match, identity) {
  if (match.kind === 'path') return identity.paths.includes(match.value);
  if (match.kind === 'remote') return [...identity.remotes.values()].includes(match.value);
  return identity.rootCommits.some((commit) => commit.startsWith(match.value));
}

export class RepositoryRegistry {
  #home;
  #env;

  constructor({ env = process.env } = {}) {
    this.#env = env;
    this.#home = new WorkflowHome(env);
  }

  get directory() {
    return this.#home.repositoriesDir;
  }

  files() {
    const directory = this.directory;
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.conf') && !entry.name.startsWith('.'))
      .map((entry) => path.join(directory, entry.name))
      .sort();
  }

  async find(repo, identity) {
    const id = identity ?? (await repositoryIdentity(repo));
    const found = [];
    for (const file of this.files()) {
      const parsed = await ConfigFile.read(repo.git, file, 'repository');
      const problems = [];
      let best = null;
      for (const line of parsed.matches) {
        const match = parseMatch(line, this.#env);
        if (match.error) problems.push(`repository.match ${match.error}`);
        else if (matches(match, id) && (!best || MATCH_KINDS[match.kind] > MATCH_KINDS[best.kind])) best = match;
      }
      if (problems.length) throw new ConfigError(`Invalid ${file}.`, { problems });
      if (best) found.push({ ...parsed, rank: MATCH_KINDS[best.kind], matchedBy: `${best.kind}:${best.value}` });
    }
    if (found.length === 0) return null;
    const top = Math.max(...found.map((entry) => entry.rank));
    const winners = found.filter((entry) => entry.rank === top);
    if (winners.length > 1) {
      throw new ConfigError('More than one repository configuration matches this repository.', {
        problems: winners.map((entry) => `${entry.file} (${entry.matchedBy})`),
        hint: 'Make one of them more specific, e.g. "match = path:<repository directory>".',
      });
    }
    return winners[0];
  }

  async registrationStatus(repo) {
    let identity;
    try {
      identity = await repositoryIdentity(repo);
    } catch {
      return 'unknown';
    }
    let unknown = false;
    for (const file of this.files()) {
      const lines = await ConfigFile.readMatches(repo.git, file);
      if (lines === null) {
        unknown = true;
        continue;
      }
      for (const line of lines) {
        const match = parseMatch(line, this.#env);
        if (!match.error && matches(match, identity)) return 'yes';
      }
    }
    return unknown ? 'unknown' : 'no';
  }
}

export function repositoryFileName(repo) {
  const main = path.basename(repo.commonDir) === '.git' ? path.dirname(repo.commonDir) : repo.root;
  const label = path.basename(main).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '') || 'repository';
  const hash = createHash('sha256').update(repo.commonDir).digest('hex').slice(0, 8);
  return `${label}-${hash}.conf`;
}

export function mainDirectory(repo) {
  return path.basename(repo.commonDir) === '.git' ? path.dirname(repo.commonDir) : repo.commonDir;
}

export function shellQuote(value) {
  return /^[A-Za-z0-9._\-/+@%:=,][A-Za-z0-9._\-/~+@%:=,]*$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function registerCommand(dir) {
  return `git-workflow repo register ${shellQuote(dir)}`;
}
